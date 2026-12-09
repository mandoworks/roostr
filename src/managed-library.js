'use strict';
// Shared content-addressed library core for skills and workflows.
//
// Zero dependencies: git runs through execFile with an argv array.

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const stateDirHelper = require('./state-dir');
const state = require('./state');

const MAX_BYTES = 8192;
const HARD_MAX_BYTES = 65536;
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const GIT_TIMEOUT_MS = 60000;

function text(v, max = 400) {
  return typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim().slice(0, max) : '';
}

function fail(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function resolveMaxBytes(value, fallback = MAX_BYTES) {
  if (value === undefined || value === null || value === '') return fallback;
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

function createManagedLibrary(config = {}) {
  const itemsKey = config.itemsKey || 'skills';
  const noun = config.noun || 'skill';
  const defaultEntryFile = config.entryFile || 'SKILL.md';
  const libraryFileName = config.libraryFileName || 'skills-library.json';
  const libraryEnv = Array.isArray(config.libraryEnv) ? config.libraryEnv : ['ROOSTR_SKILLS_LIBRARY'];
  const rootDirName = config.rootDirName || 'skills';
  const rootEnv = Array.isArray(config.rootEnv) ? config.rootEnv : ['ROOSTR_SKILLS_DIR'];
  const tmpPrefix = config.tmpPrefix || 'roostr-skill-';

  const optDir = typeof config.dir === 'string' && config.dir ? config.dir : '';
  const libraryFile = config.libraryFile || (optDir ? path.join(optDir, libraryFileName) : '');
  const rootDir = config.rootDir || (optDir ? path.join(optDir, rootDirName) : '');
  const execFn = config.execFile || execFile;
  // A library may raise its own default size limit (skills do); the hard cap still applies.
  const defaultMaxBytes = Number.isInteger(config.defaultMaxBytes) && config.defaultMaxBytes > 0
    ? Math.min(config.defaultMaxBytes, HARD_MAX_BYTES)
    : MAX_BYTES;

  function emptyDoc() {
    return { schema: 1, trustedSources: [], [itemsKey]: [] };
  }

  function normalizeDoc(raw) {
    const doc = emptyDoc();
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return doc;
    if (Array.isArray(raw.trustedSources)) {
      doc.trustedSources = [...new Set(raw.trustedSources.map((s) => text(s, 2000)).filter(Boolean))];
    }
    for (const s of Array.isArray(raw[itemsKey]) ? raw[itemsKey] : []) {
      if (!s || typeof s !== 'object') continue;
      const name = text(s.name, 80);
      if (!name) continue;
      const revisions = [];
      for (const r of Array.isArray(s.revisions) ? s.revisions : []) {
        if (!r || typeof r !== 'object') continue;
        const hash = text(r.hash, 64).toLowerCase();
        if (!HASH_RE.test(hash)) continue;
        const rev = {
          hash,
          path: text(r.path, 2000),
          bytes: Number.isFinite(Number(r.bytes)) ? Number(r.bytes) : 0,
          maxBytes: Number.isInteger(Number(r.maxBytes)) && Number(r.maxBytes) > 0
            ? Math.min(Number(r.maxBytes), HARD_MAX_BYTES)
            : defaultMaxBytes,
          createdAt: text(r.createdAt, 40),
          checks: Array.isArray(r.checks)
            ? r.checks.map((c) => ({ id: text(c && c.id, 40), ok: Boolean(c && c.ok), detail: text(c && c.detail, 400) }))
            : [],
          state: ['unverified', 'verified', 'disabled'].includes(r.state) ? r.state : 'unverified',
          reviewNote: text(r.reviewNote, 1000),
          reviewedBy: text(r.reviewedBy, 120),
          reviewedAt: text(r.reviewedAt, 40),
        };
        if (typeof r.kind === 'string' && r.kind) rev.kind = text(r.kind, 40);
        if (typeof r.entryFile === 'string' && r.entryFile) rev.entryFile = text(r.entryFile, 200);
        revisions.push(rev);
      }
      if (!revisions.length) continue;
      const item = {
        name,
        source: text(s.source, 2000),
        trustedSource: Boolean(s.trustedSource),
        state: ['unverified', 'verified', 'disabled'].includes(s.state) ? s.state : 'unverified',
        revisions,
      };
      if (typeof s.kind === 'string' && s.kind) item.kind = text(s.kind, 40);
      doc[itemsKey].push(item);
    }
    return doc;
  }

  function resolvedLibraryFile() {
    return libraryFile || stateDirHelper.resolvePath(libraryFileName, libraryEnv);
  }

  function resolvedRoot() {
    return rootDir || stateDirHelper.resolvePath(rootDirName, rootEnv);
  }

  function revisionDir(name, hash) {
    return path.join(resolvedRoot(), name, hash);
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
    fs.mkdirSync(resolvedRoot(), { recursive: true, mode: 0o700 });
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

  function ensureSeeded() {
    const file = resolvedLibraryFile();
    if (fs.existsSync(file)) return;
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    state.withFileLock(file, () => {
      if (fs.existsSync(file)) return;
      const doc = emptyDoc();
      if (typeof config.seed === 'function') {
        config.seed(doc, { stageImport, applyImport });
      }
      writeDoc(doc);
    });
  }

  function load() {
    ensureSeeded();
    const raw = readDoc();
    return raw || emptyDoc();
  }

  function findItem(doc, name) {
    return doc[itemsKey].find((s) => s.name === name) || null;
  }

  function findRevision(item, hashOrPrefix) {
    const wanted = text(hashOrPrefix, 64).toLowerCase();
    if (!wanted) throw fail('revision hash is required');
    const matches = item.revisions.filter((r) => r.hash.startsWith(wanted));
    if (matches.length === 0) throw fail(`unknown revision ${wanted}`, 404);
    if (matches.length > 1) throw fail(`ambiguous revision ${wanted}`, 400);
    return matches[0];
  }

  function activeRevision(item) {
    if (!item) return null;
    for (let i = item.revisions.length - 1; i >= 0; i -= 1) {
      if (item.revisions[i].state === 'verified') return item.revisions[i];
    }
    return null;
  }

  function latestRevision(item) {
    return item && item.revisions.length ? item.revisions[item.revisions.length - 1] : null;
  }

  function pointer(rev) {
    if (typeof config.pointer === 'function') return config.pointer(rev);
    return path.join(rev.path, rev.entryFile || defaultEntryFile);
  }

  function collectTree(root) {
    const realRoot = fs.realpathSync(root);
    const files = [];
    function walk(dir, relBase, depth) {
      if (depth > 24) throw fail(`${noun} directory is too deep`);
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
          if (!isInside(realRoot, real)) throw fail(`symlink escapes the ${noun} directory: ${rel}`);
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
    if (typeof config.resolveLocalSpec === 'function') {
      const resolved = config.resolveLocalSpec(raw, stat);
      return { type: 'local', root: resolved.root, source: resolved.source || resolved.root, subdir: parseSubdir(explicitSubdir), singleFile: resolved.singleFile || null };
    }
    let root;
    if (stat.isDirectory()) {
      root = path.resolve(raw);
    } else if (stat.isFile() && path.basename(raw) === defaultEntryFile) {
      root = path.dirname(path.resolve(raw));
    } else {
      throw fail(`import path must be a directory or a ${defaultEntryFile} file`);
    }
    return { type: 'local', root, source: root, subdir: parseSubdir(explicitSubdir) };
  }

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
    const tree = meta.singleFile
      ? { files: [{ abs: meta.singleFile, rel: path.basename(meta.singleFile) }], root }
      : collectTree(root);
    const maxBytes = resolveMaxBytes(meta.maxBytes, defaultMaxBytes);
    const validated = config.validate(tree, { ...meta, maxBytes });
    const name = text(validated.name, 80);
    if (!NAME_RE.test(name)) throw fail(`invalid ${noun} name: ${name || '(missing)'}`);
    const dir = revisionDir(name, '');
    if (!isInside(resolvedRoot(), dir)) throw fail(`${noun} name escapes the library`);
    const bytes = validated.bytes;
    if (bytes.length > maxBytes) throw fail(`${validated.entryFile || defaultEntryFile} is ${bytes.length} bytes, over the ${maxBytes} byte limit`);
    const treeHash = treeDigest(tree);
    const hash = hashBytes(Buffer.concat([bytes, Buffer.from(`\n${treeHash}`, 'utf8')]));
    const existing = findItem(doc, name);
    const sameSource = existing && existing.source === meta.source;
    if (existing && !sameSource && !meta.seed && !meta.replace) throw fail(`${noun} already exists from another source: ${name}`, 409);
    if (existing && sameSource && existing.revisions.some((r) => r.hash === hash)) {
      return { existing: true, name, hash, revision: existing.revisions.find((r) => r.hash === hash) };
    }
    const checks = validated.checks || [];
    const failed = checks.filter((c) => !c.ok);
    if (failed.length) throw fail(`mechanical checks failed: ${failed.map((c) => c.id).join(', ')}`);
    return {
      existing: false,
      name,
      hash,
      treeHash,
      bytes,
      checks,
      tree,
      source: meta.source,
      seed: Boolean(meta.seed),
      actor: text(meta.actor, 120),
      maxBytes,
      kind: validated.kind || null,
      entryFile: validated.entryFile || null,
    };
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
    if (!isInside(fs.realpathSync(resolvedRoot()), normalizedDest)) {
      throw fail('copied revision escaped the library');
    }
    const trusted = staged.seed || doc.trustedSources.includes(staged.source);
    const createdAt = new Date().toISOString();
    // A trusted source still names who ran the sync: the reviewer is the actor
    // when one was given, and the mechanical seed only when it was not. A byte
    // change always creates a new revision, so the name travels with the bytes.
    const reviewer = trusted ? (staged.actor || 'seed') : '';
    const revision = {
      hash: staged.hash,
      treeHash: staged.treeHash || null,
      path: normalizedDest,
      bytes: staged.bytes.length,
      maxBytes: staged.maxBytes || defaultMaxBytes,
      createdAt,
      checks: staged.checks,
      state: trusted ? 'verified' : 'unverified',
      reviewNote: staged.seed ? 'seeded from repo' : (trusted ? 'trusted sync' : ''),
      reviewedBy: reviewer,
      reviewedAt: trusted ? createdAt : '',
    };
    if (staged.kind) revision.kind = staged.kind;
    if (staged.entryFile) revision.entryFile = staged.entryFile;
    let item = findItem(doc, staged.name);
    if (!item) {
      item = {
        name: staged.name,
        source: staged.source,
        trustedSource: trusted,
        state: trusted ? 'verified' : 'unverified',
        revisions: [],
      };
      if (staged.kind) item.kind = staged.kind;
      doc[itemsKey].push(item);
    }
    item.source = staged.source;
    item.trustedSource = doc.trustedSources.includes(staged.source);
    if (staged.kind) item.kind = staged.kind;
    if (item.state !== 'disabled') item.state = revision.state;
    item.revisions.push(revision);
    doc[itemsKey].sort((a, b) => a.name.localeCompare(b.name));
    return revision;
  }

  async function cloneUrl(spec) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), tmpPrefix));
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

  async function importItem(input, opts = {}) {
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
        const staged = stageImport(root, doc, { source, maxBytes: opts.maxBytes, replace: Boolean(opts.replace), singleFile: spec.singleFile, actor });
        if (staged.existing) return { doc, value: { [noun]: findItem(doc, staged.name), revision: staged.revision, existing: true } };
        const revision = applyImport(doc, staged);
        const item = findItem(doc, staged.name);
        return { doc, value: { [noun]: item, revision, existing: false } };
      });
      return { ...value, actor };
    } finally {
      if (cleanup) cleanup();
    }
  }

  function queue() {
    const doc = load();
    const items = [];
    for (const item of doc[itemsKey]) {
      if (item.state === 'disabled') continue;
      for (const rev of item.revisions) {
        if (rev.state !== 'unverified') continue;
        items.push({
          name: item.name,
          kind: rev.kind || item.kind || null,
          source: item.source,
          trustedSource: Boolean(item.trustedSource),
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
      const item = findItem(doc, text(name, 80));
      if (!item) throw fail(`unknown ${noun}: ${name}`, 404);
      const revision = findRevision(item, hash);
      const failed = (revision.checks || []).filter((c) => !c.ok);
      if (failed.length) throw fail(`mechanical checks failed: ${failed.map((c) => c.id).join(', ')}`);
      revision.state = 'verified';
      revision.reviewedBy = actor;
      revision.reviewNote = note;
      revision.reviewedAt = new Date().toISOString();
      if (latestRevision(item) === revision && item.state !== 'disabled') item.state = 'verified';
      return { doc, value: { name: item.name, revision } };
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
        const item = findItem(doc, text(name, 80));
        if (!item) throw fail(`unknown ${noun}: ${name}`, 404);
        const pending = [...item.revisions].reverse().find((r) => r.state === 'unverified');
        const latest = latestRevision(item);
        if (!pending) {
          if (latest && latest.state === 'verified') {
            results.push({ name: item.name, hash: latest.hash });
            continue;
          }
          throw fail(`no pending revision for ${name}`, 404);
        }
        const verified = verify(item.name, pending.hash, { actor, note });
        results.push({ name: item.name, hash: verified.revision.hash });
      } catch (e) {
        errors.push({ name, error: e.message });
      }
    }
    return { verified: results, errors };
  }

  function setEnabled(name, enabled) {
    return mutate((doc) => {
      const item = findItem(doc, text(name, 80));
      if (!item) throw fail(`unknown ${noun}: ${name}`, 404);
      item.state = enabled ? (activeRevision(item) ? 'verified' : 'unverified') : 'disabled';
      return { doc, value: { name: item.name, state: item.state } };
    });
  }

  function safeRead(file) {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      return '';
    }
  }

  function diff(name, hash) {
    const doc = load();
    const item = findItem(doc, text(name, 80));
    if (!item) throw fail(`unknown ${noun}: ${name}`, 404);
    const revision = findRevision(item, hash);
    const index = item.revisions.indexOf(revision);
    const previous = index > 0 ? item.revisions[index - 1] : null;
    const before = previous ? safeRead(pointer(previous)) : '';
    const after = safeRead(pointer(revision));
    const entryName = revision.entryFile || defaultEntryFile;
    return unifiedDiff(before, after, `a/${item.name}/${entryName}`, `b/${item.name}/${revision.hash}/${entryName}`);
  }

  function trust(source) {
    const value = text(source, 2000);
    if (!value) throw fail('source is required');
    return mutate((doc) => {
      if (!doc.trustedSources.includes(value)) doc.trustedSources.push(value);
      for (const item of doc[itemsKey]) {
        if (item.source !== value) continue;
        item.trustedSource = true;
        const latest = latestRevision(item);
        if (latest && latest.state === 'unverified') {
          latest.state = 'verified';
          latest.reviewedBy = 'trusted-source';
          latest.reviewNote = 'trusted source';
          latest.reviewedAt = new Date().toISOString();
          if (item.state !== 'disabled') item.state = 'verified';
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
      for (const item of doc[itemsKey]) {
        if (item.source === value) item.trustedSource = false;
      }
      return { doc, value: { source: value, trusted: false } };
    });
  }

  return {
    resolvedLibraryFile,
    resolvedRoot,
    readDoc,
    writeDoc,
    mutate,
    ensureSeeded,
    load,
    findItem,
    findRevision,
    activeRevision,
    latestRevision,
    pointer,
    parseImportSpec,
    stageImport,
    applyImport,
    importItem,
    queue,
    verify,
    verifyBulk,
    setEnabled,
    diff,
    trust,
    untrust,
  };
}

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

module.exports = {
  MAX_BYTES,
  HARD_MAX_BYTES,
  NAME_RE,
  HASH_RE,
  text,
  fail,
  resolveMaxBytes,
  isInside,
  hashBytes,
  createManagedLibrary,
  unifiedDiff,
};

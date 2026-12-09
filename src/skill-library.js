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
const managed = require('./managed-library');

const {
  MAX_BYTES,
  HARD_MAX_BYTES,
  NAME_RE,
  HASH_RE,
  text,
  fail,
  unifiedDiff,
} = managed;

const REPO_ROOT = path.join(__dirname, '..');
const REPO_SKILLS = path.join(REPO_ROOT, 'skills');
const LIBRARY_FILE = 'skills-library.json';
const COMPLIANCE_FILE = 'skills-compliance.jsonl';
const MAX_COMPLIANCE = 2000;
const SKILLS_DIR = 'skills';
const TASK_FILE = path.join('docs', 'orchestration', 'tasks.json');

const USAGE = [
  'usage: roostr skills import <path|https-url> [subdir] [--actor <name>] [--max-bytes <n>] [--replace] [--json]',
  '       roostr skills sync <dir> [--trust] [--replace] [--actor <name>] [--json]',
  '       roostr skills sync --from-repo <dir> [--actor <name>] [--json]',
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

// createLibrary scopes every path under one state dir. The CLI uses the default
// library from ~/.roostr; the Web bridge passes the dashboard's state dir.
function createLibrary(options = {}) {
  const optDir = typeof options.dir === 'string' && options.dir ? options.dir : '';
  const libraryFile = options.libraryFile
    || (optDir ? path.join(optDir, LIBRARY_FILE) : '');
  const skillsRoot = options.skillsDir
    || (optDir ? path.join(optDir, SKILLS_DIR) : '');

  function resolvedComplianceFile() {
    return optDir
      ? path.join(optDir, COMPLIANCE_FILE)
      : stateDirHelper.resolvePath(COMPLIANCE_FILE, ['ROOSTR_SKILLS_COMPLIANCE']);
  }

  function refreshChecks(name, bytes, front, source, maxBytes = HARD_MAX_BYTES) {
    return [
      { id: 'front-matter', ok: Boolean(front && front.name && front.description), detail: front ? 'name and description parsed' : 'missing or incomplete front matter' },
      { id: 'name', ok: Boolean(name && NAME_RE.test(name)), detail: name || 'name missing' },
      { id: 'size', ok: bytes <= maxBytes, detail: `${bytes}/${maxBytes} bytes` },
      { id: 'source', ok: Boolean(source), detail: source },
    ];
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

  const core = managed.createManagedLibrary({
    dir: optDir,
    libraryFile,
    libraryFileName: LIBRARY_FILE,
    libraryEnv: ['ROOSTR_SKILLS_LIBRARY'],
    rootDir: skillsRoot,
    rootDirName: SKILLS_DIR,
    rootEnv: ['ROOSTR_SKILLS_DIR'],
    itemsKey: 'skills',
    defaultMaxBytes: HARD_MAX_BYTES,
    noun: 'skill',
    entryFile: 'SKILL.md',
    tmpPrefix: 'roostr-skill-',
    execFile: options.execFile,
    validate(tree, meta = {}) {
      const { bytes, front } = readFront(tree.root);
      if (!front) throw fail('SKILL.md must start with a --- front matter block with name and description');
      const name = text(front.name, 80);
      const checks = refreshChecks(name, bytes.length, front, meta.source, meta.maxBytes || HARD_MAX_BYTES);
      return { name, bytes, checks, entryFile: 'SKILL.md' };
    },
    seed(doc, { stageImport, applyImport }) {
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
    },
  });

  const {
    resolvedLibraryFile,
    resolvedRoot: resolvedSkillsRoot,
    ensureSeeded,
    load,
    findItem: findSkill,
    activeRevision,
    latestRevision,
    pointer,
    parseImportSpec,
    importItem: importSkill,
    queue,
    verify,
    verifyBulk,
    setEnabled,
    diff,
    trust,
    untrust,
  } = core;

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
    const { file } = readTasks();
    let result = null;
    state.updateTaskFile(file, (raw) => {
      const task = (raw.tasks || []).find((t) => t && t.id === text(taskId, 120));
      if (!task) throw fail(`unknown task: ${taskId}`, 404);
      const skills = Array.isArray(task.skills) ? task.skills.slice() : [];
      if (!skills.includes(skill.name)) {
        if (skills.length >= 3) throw fail('a task accepts at most 3 skills');
        skills.push(skill.name);
      }
      task.skills = skills;
      result = { taskId: task.id, skills, state: skill.state };
    });
    return result;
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

// ------------------------------------------------------------------------ CLI

const defaultLibrary = createLibrary();

function pair(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--note' || arg === '--actor' || arg === '--subdir' || arg === '--max-bytes' || arg === '--from-repo') {
      flags[arg.slice(2)] = args[i + 1] === undefined ? '' : args[i + 1];
      i += 1;
    } else if (arg === '--json') {
      flags.json = true;
    } else if (arg === '--replace') {
      flags.replace = true;
    } else if (arg === '--trust') {
      flags.trust = true;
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

// Import every skill under one directory, the single-source-of-truth flow: the
// skills repo is edited, and this copies each changed skill into the library.
// A skill whose bytes did not change is left alone; one that fails a check (too
// big, a broken link) is reported and the rest still import. With --trust each
// skill's own path is a trusted source, so its revisions start verified.
async function importDir(root, flags, { lib, actor }) {
  const entries = fs.readdirSync(root, { withFileTypes: true });
  const out = { imported: [], unchanged: [], skipped: [], failed: [] };
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith('.')) continue;
    const skillDir = path.join(root, entry.name);
    let isDir = false;
    try {
      isDir = fs.statSync(skillDir).isDirectory();
    } catch {
      out.skipped.push({ name: entry.name, reason: 'broken link' });
      continue;
    }
    if (!isDir) continue;
    if (!fs.existsSync(path.join(skillDir, 'SKILL.md'))) {
      out.skipped.push({ name: entry.name, reason: 'no SKILL.md' });
      continue;
    }
    try {
      if (flags.trust) lib.trust(skillDir);
      const res = await lib.importSkill(skillDir, { actor, replace: Boolean(flags.replace) });
      const row = {
        name: res.skill.name, hash: res.revision.hash.slice(0, 10), state: res.revision.state || res.skill.state,
      };
      if (!res.existing && typeof lib.diff === 'function') {
        try { Object.assign(row, diffStat(lib.diff(res.skill.name, res.revision.hash))); } catch {}
      }
      (res.existing ? out.unchanged : out.imported).push(row);
    } catch (e) {
      out.failed.push({ name: entry.name, error: e.message });
    }
  }
  return out;
}

// A unified diff is enough for a per-skill stat: the header lines are skipped
// and the remaining +/- lines are counted.
function diffStat(diffText) {
  let added = 0;
  let removed = 0;
  for (const line of String(diffText || '').split('\n')) {
    if (!line || line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) added += 1;
    else if (line.startsWith('-')) removed += 1;
  }
  return { added, removed };
}

async function syncDir(dir, flags, { stdout, stderr, lib }) {
  if (!dir) {
    stderr.write('roostr skills sync: needs a directory\n');
    return 2;
  }
  const root = path.resolve(dir);
  let out;
  try {
    out = await importDir(root, flags, { lib, actor: flags.actor || 'cli' });
  } catch (e) {
    stderr.write(`roostr skills sync: ${e.message}\n`);
    return 1;
  }
  if (flags.json) {
    stdout.write(JSON.stringify(out, null, 2) + '\n');
  } else {
    for (const r of out.imported) stdout.write(`imported ${r.name} ${r.hash} ${r.state}\n`);
    for (const r of out.failed) stderr.write(`failed ${r.name}: ${r.error}\n`);
    for (const r of out.skipped) stderr.write(`skipped ${r.name}: ${r.reason}\n`);
    stdout.write(`${out.imported.length} imported, ${out.unchanged.length} unchanged, ${out.failed.length} failed, ${out.skipped.length} skipped\n`);
  }
  return out.failed.length ? 1 : 0;
}

// The one command: sync the skills repo into the library with trust, refresh
// the shipped copies, rebuild the index, and report the per-skill diff stat
// plus who reviewed each new revision. A failure in one step still runs the
// rest so a broken skill never hides the shipped-copy or index state.
async function syncFromRepo(dir, flags, { stdout, stderr, lib, shippedDir }) {
  if (!dir) {
    stderr.write('roostr skills sync --from-repo: needs the skills repo path\n');
    return 2;
  }
  const root = path.resolve(dir);
  const actor = flags.actor || 'cli';
  let out;
  try {
    out = await importDir(root, { ...flags, trust: true }, { lib, actor });
  } catch (e) {
    stderr.write(`roostr skills sync: ${e.message}\n`);
    return 1;
  }

  const shipped = syncShippedCopies(root, shippedDir);

  let index = { skills: 0, generatedAt: '' };
  try {
    const skillsIndex = require('./skills-index');
    const built = skillsIndex.buildIndex();
    const doc = skillsIndex.writeIndex(built);
    index = { skills: doc.skills.length, generatedAt: doc.generatedAt, roots: built.roots };
  } catch (e) {
    stderr.write(`roostr skills sync: could not write index: ${e.message}\n`);
  }

  const report = {
    mode: 'from-repo',
    repo: root,
    actor,
    imported: out.imported,
    unchanged: out.unchanged.map((r) => r.name),
    skipped: out.skipped,
    failed: out.failed,
    shipped,
    index,
  };
  if (flags.json) {
    stdout.write(JSON.stringify(report, null, 2) + '\n');
  } else {
    stdout.write(`synced from ${root} as ${actor}\n`);
    for (const r of out.imported) {
      stdout.write(`  + ${r.name} ${r.hash} +${r.added || 0} -${r.removed || 0}\n`);
    }
    for (const r of out.unchanged) stdout.write(`  = ${r.name}\n`);
    for (const r of out.failed) stderr.write(`failed ${r.name}: ${r.error}\n`);
    for (const r of out.skipped) stderr.write(`skipped ${r.name}: ${r.reason}\n`);
    stdout.write(`shipped: ${shipped.synced.length ? `synced ${shipped.synced.join(', ')}` : 'in sync'}\n`);
    if (shipped.missing.length) stderr.write(`not in the skills repo: ${shipped.missing.join(', ')}\n`);
    stdout.write(`indexed ${index.skills} skill(s)\n`);
    stdout.write(`${out.imported.length} imported, ${out.unchanged.length} unchanged, ${out.failed.length} failed, ${out.skipped.length} skipped\n`);
  }
  return out.failed.length || shipped.missing.length || !shipped.inSync ? 1 : 0;
}

// Copy the repo text into ./skills, then read it back so the report says what
// really changed. The check never writes, so a repo-less machine is untouched.
function syncShippedCopies(repo, shippedDir) {
  const sync = require('../scripts/sync-shipped-skills');
  const shipped = shippedDir || sync.defaultShipped();
  const before = sync.inspect(repo, { shipped });
  const sink = { write: () => {} };
  sync.run(repo, { shipped, out: sink });
  const after = sync.inspect(repo, { shipped });
  return {
    synced: before.differing,
    drift: after.differing,
    missing: after.missing,
    inSync: after.differing.length === 0,
  };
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
  // Marking content as reviewed or trusted is a human act. A guardrail, not a
  // sandbox: see docs/wiki/approvals.md.
  if ((sub === 'verify' || sub === 'trust' || (sub === 'sync' && (flags.trust || flags['from-repo'] !== undefined))) && (deps.env || process.env).ROOSTR_WORKER) {
    stderr.write(`roostr skills ${sub}: refused inside a worker (ROOSTR_WORKER is set); a person must run it\n`);
    return 4;
  }
  if (sub === 'index') return require('./skills-index').main(argv, deps);
  if (sub === 'recommend') return require('./skills-index').main(argv, deps);
  if (sub === 'lint') return require('./skills-index').main(argv, deps);
  if (sub === 'sync') {
    if (flags['from-repo'] !== undefined) {
      return syncFromRepo(flags['from-repo'] || positional[0], flags, { stdout, stderr, lib, shippedDir: deps.shippedDir });
    }
    return syncDir(positional[0], flags, { stdout, stderr, lib });
  }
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

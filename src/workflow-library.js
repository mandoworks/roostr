'use strict';
// The managed workflow library (~/.roostr/workflows).
//
// Supports two workflow kinds under one catalog:
//   - sop: Markdown playbook with YAML front matter (WORKFLOW.md / *.md)
//   - dag: Executable roostr tasks JSON / workflow template (workflow.json / *.json)
//
// Both share the content-addressed revision/trust/diff/grant pipeline via
// src/managed-library.js. Zero external dependencies.

const fs = require('node:fs');
const path = require('node:path');
const stateDirHelper = require('./state-dir');
const state = require('./state');
const managed = require('./managed-library');
const { parseFrontMatter } = require('./skills-index');

const {
  MAX_BYTES,
  HARD_MAX_BYTES,
  NAME_RE,
  HASH_RE,
  text,
  fail,
  unifiedDiff,
} = managed;

const LIBRARY_FILE = 'workflows-library.json';
const WORKFLOWS_DIR = 'workflows';
const GRANTS_FILE = 'workflows-grants.json';
const EXECUTIONS_FILE = 'workflows-executions.jsonl';
const VALID_KINDS = ['sop', 'dag'];

const USAGE = [
  'usage: roostr workflows import <path|https-url> [subdir] [--actor <name>] [--max-bytes <n>] [--replace] [--json]',
  '       roostr workflows queue [--json]',
  '       roostr workflows verify <name> <hash> [--note <text>] [--actor <name>] [--json]',
  '       roostr workflows verify --all <name...> [--note <text>] [--actor <name>] [--json]',
  '       roostr workflows disable <name>',
  '       roostr workflows enable <name>',
  '       roostr workflows diff <name> <hash>',
  '       roostr workflows trust <source>',
  '       roostr workflows untrust <source>',
  '       roostr workflows list [--json]',
].join('\n');

function findDagEntry(tree) {
  const candidates = ['workflow.json', 'tasks.json'];
  for (const rel of candidates) {
    const found = tree.files.find((f) => f.rel === rel);
    if (found) return found;
  }
  const jsonFiles = tree.files.filter((f) => !f.rel.includes(path.sep) && f.rel.endsWith('.json'));
  return jsonFiles.length === 1 ? jsonFiles[0] : null;
}

function findSopEntry(tree) {
  const candidates = ['WORKFLOW.md', 'SKILL.md'];
  for (const rel of candidates) {
    const found = tree.files.find((f) => f.rel === rel);
    if (found) return found;
  }
  const mdFiles = tree.files.filter((f) => !f.rel.includes(path.sep) && f.rel.endsWith('.md'));
  return mdFiles.length === 1 ? mdFiles[0] : null;
}

function validateDag(rawJson) {
  let doc;
  try {
    doc = JSON.parse(rawJson);
  } catch (e) {
    throw fail(`invalid workflow DAG JSON: ${e.message}`);
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw fail('workflow DAG must be a JSON object');
  }
  const name = text(doc.name || doc.id, 80);
  if (!NAME_RE.test(name)) throw fail(`invalid workflow name: ${name || '(missing)'}`);
  const tasks = Array.isArray(doc.tasks) ? doc.tasks : null;
  if (!tasks || !tasks.length) throw fail('workflow DAG must contain a non-empty tasks array');

  const ids = new Set();
  const depsById = new Map();
  for (const t of tasks) {
    if (!t || typeof t !== 'object') throw fail('workflow DAG task must be an object');
    const tid = text(t.id, 80);
    if (!tid) throw fail('workflow DAG task is missing id');
    if (ids.has(tid)) throw fail(`duplicate task id in workflow DAG: ${tid}`);
    ids.add(tid);
    const deps = Array.isArray(t.depends_on) ? t.depends_on.map((d) => text(d, 80)) : [];
    depsById.set(tid, deps);
  }
  for (const [tid, deps] of depsById.entries()) {
    for (const d of deps) {
      if (!ids.has(d)) throw fail(`workflow DAG task ${tid} depends on unknown task ${d}`);
    }
  }
  // Cycle detection via 3-color DFS
  const color = new Map(); // 0=unvisited, 1=visiting, 2=done
  function dfs(u) {
    const c = color.get(u) || 0;
    if (c === 1) throw fail(`workflow DAG contains a cycle involving ${u}`);
    if (c === 2) return;
    color.set(u, 1);
    for (const v of depsById.get(u) || []) dfs(v);
    color.set(u, 2);
  }
  for (const tid of ids) dfs(tid);
  return { name, taskCount: tasks.length };
}

function createWorkflowLibrary(options = {}) {
  const optDir = typeof options.dir === 'string' && options.dir ? options.dir : '';
  const libraryFile = options.libraryFile || (optDir ? path.join(optDir, LIBRARY_FILE) : '');
  const workflowsRoot = options.workflowsDir || (optDir ? path.join(optDir, WORKFLOWS_DIR) : '');

  function resolvedGrantsFile() {
    return optDir
      ? path.join(optDir, GRANTS_FILE)
      : stateDirHelper.resolvePath(GRANTS_FILE, ['ROOSTR_WORKFLOWS_GRANTS']);
  }

  function resolvedExecutionsFile() {
    return optDir
      ? path.join(optDir, EXECUTIONS_FILE)
      : stateDirHelper.resolvePath(EXECUTIONS_FILE, ['ROOSTR_WORKFLOWS_EXECUTIONS']);
  }

  const core = managed.createManagedLibrary({
    dir: optDir,
    libraryFile,
    libraryFileName: LIBRARY_FILE,
    libraryEnv: ['ROOSTR_WORKFLOWS_LIBRARY'],
    rootDir: workflowsRoot,
    rootDirName: WORKFLOWS_DIR,
    rootEnv: ['ROOSTR_WORKFLOWS_DIR'],
    itemsKey: 'workflows',
    noun: 'workflow',
    entryFile: 'WORKFLOW.md',
    tmpPrefix: 'roostr-workflow-',
    execFile: options.execFile,
    resolveLocalSpec(raw, stat) {
      if (stat.isDirectory()) {
        return { root: path.resolve(raw), source: path.resolve(raw) };
      }
      if (stat.isFile() && (raw.endsWith('.md') || raw.endsWith('.json'))) {
        const abs = path.resolve(raw);
        return { root: path.dirname(abs), source: abs, singleFile: abs };
      }
      throw fail('import path must be a directory, a .md playbook, or a .json workflow DAG');
    },
    validate(tree, meta = {}) {
      const dagFile = findDagEntry(tree);
      const sopFile = dagFile ? null : findSopEntry(tree);
      const maxBytes = meta.maxBytes || MAX_BYTES;

      if (dagFile) {
        const bytes = fs.readFileSync(dagFile.abs);
        const parsed = validateDag(bytes.toString('utf8'));
        const checks = [
          { id: 'dag-schema', ok: true, detail: `${parsed.taskCount} tasks, acyclic` },
          { id: 'name', ok: NAME_RE.test(parsed.name), detail: parsed.name },
          { id: 'size', ok: bytes.length <= maxBytes, detail: `${bytes.length}/${maxBytes} bytes` },
          { id: 'source', ok: Boolean(meta.source), detail: meta.source || '' },
        ];
        return { name: parsed.name, bytes, checks, kind: 'dag', entryFile: dagFile.rel };
      }

      if (sopFile) {
        const bytes = fs.readFileSync(sopFile.abs);
        const front = parseFrontMatter(bytes.toString('utf8'));
        if (!front) throw fail(`${sopFile.rel} must start with a --- front matter block with name and description`);
        const name = text(front.name, 80);
        const checks = [
          { id: 'front-matter', ok: Boolean(front && front.name && front.description), detail: 'name and description parsed' },
          { id: 'name', ok: NAME_RE.test(name), detail: name || 'name missing' },
          { id: 'size', ok: bytes.length <= maxBytes, detail: `${bytes.length}/${maxBytes} bytes` },
          { id: 'source', ok: Boolean(meta.source), detail: meta.source || '' },
        ];
        return { name, bytes, checks, kind: 'sop', entryFile: sopFile.rel };
      }

      throw fail('workflow must contain WORKFLOW.md / *.md (sop) or workflow.json / *.json (dag)');
    },
  });

  const {
    resolvedLibraryFile,
    resolvedRoot: resolvedWorkflowsRoot,
    load,
    findItem: findWorkflow,
    activeRevision,
    latestRevision,
    pointer,
    parseImportSpec,
    importItem: importWorkflow,
    queue,
    verify: coreVerify,
    verifyBulk,
    setEnabled: coreSetEnabled,
    diff,
    trust,
    untrust,
  } = core;

  // --- launch grants (keyed by workflow + hash) ---------------------------
  function readGrants() {
    try {
      const raw = JSON.parse(fs.readFileSync(resolvedGrantsFile(), 'utf8'));
      if (raw && Array.isArray(raw.grants)) return raw.grants;
    } catch {}
    return [];
  }

  function writeGrants(grants) {
    const file = resolvedGrantsFile();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    state.writeJson(file, { schema: 1, grants });
    try { fs.chmodSync(file, 0o600); } catch {}
  }

  function hasLaunchGrant(name, hash) {
    const h = text(hash, 64).toLowerCase();
    return readGrants().some((g) => g && g.workflow === name && g.hash === h);
  }

  function grantLaunch(name, hash, actor) {
    const h = text(hash, 64).toLowerCase();
    const who = text(actor, 120);
    if (!who) throw fail('actor is required for launch grant');
    if (!HASH_RE.test(h)) throw fail('valid revision hash is required for launch grant');
    const grants = readGrants().filter((g) => !(g && g.workflow === name && g.hash === h));
    const record = { workflow: name, hash: h, actor: who, granted_at: new Date().toISOString() };
    grants.push(record);
    writeGrants(grants);
    return record;
  }

  function revokeGrants(name) {
    const grants = readGrants();
    const next = grants.filter((g) => g && g.workflow !== name);
    if (next.length !== grants.length) writeGrants(next);
  }

  function verify(name, hash, opts = {}) {
    const res = coreVerify(name, hash, opts);
    revokeGrants(res.name);
    return res;
  }

  function setEnabled(name, enabled) {
    const res = coreSetEnabled(name, enabled);
    if (!enabled) revokeGrants(res.name);
    return res;
  }

  function recordExecution(entry = {}) {
    const file = resolvedExecutionsFile();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const row = {
      at: text(entry.at, 40) || new Date().toISOString(),
      actor: text(entry.actor, 120),
      workflow: text(entry.workflow, 80),
      hash: text(entry.hash, 64).toLowerCase(),
      target_host: text(entry.target_host, 80),
      cwd: text(entry.cwd, 500),
      argv: Array.isArray(entry.argv) ? entry.argv.map((a) => text(String(a), 400)) : [],
      exit_status: Number.isFinite(Number(entry.exit_status)) ? Number(entry.exit_status) : null,
      duration_ms: Number.isFinite(Number(entry.duration_ms)) ? Number(entry.duration_ms) : null,
    };
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch {}
    return row;
  }

  function listWorkflows() {
    const doc = load();
    return doc.workflows.map((w) => {
      const latest = latestRevision(w);
      const active = activeRevision(w);
      return {
        name: w.name,
        kind: (active && active.kind) || (latest && latest.kind) || w.kind || 'sop',
        source: w.source,
        trustedSource: Boolean(w.trustedSource),
        state: w.state,
        active: active ? { hash: active.hash, bytes: active.bytes, kind: active.kind || w.kind || 'sop', path: pointer(active) } : null,
        latest: latest ? {
          hash: latest.hash,
          bytes: latest.bytes,
          kind: latest.kind || w.kind || 'sop',
          state: latest.state,
          createdAt: latest.createdAt,
          checks: latest.checks,
          reviewNote: latest.reviewNote,
          reviewedBy: latest.reviewedBy,
          path: pointer(latest),
        } : null,
        revisions: w.revisions.map((r) => ({
          hash: r.hash,
          bytes: r.bytes,
          kind: r.kind || w.kind || 'sop',
          state: r.state,
          createdAt: r.createdAt,
          reviewNote: r.reviewNote,
          reviewedBy: r.reviewedBy,
        })),
      };
    });
  }

  return {
    libraryFile: resolvedLibraryFile,
    workflowsRoot: resolvedWorkflowsRoot,
    grantsFile: resolvedGrantsFile,
    executionsFile: resolvedExecutionsFile,
    load,
    importWorkflow,
    parseImportSpec,
    list: listWorkflows,
    queue,
    verify,
    verifyBulk,
    disable: (name) => setEnabled(name, false),
    enable: (name) => setEnabled(name, true),
    diff,
    trust,
    untrust,
    hasLaunchGrant,
    grantLaunch,
    revokeGrants,
    recordExecution,
    activeRevision,
    latestRevision,
    pointer,
  };
}

// ------------------------------------------------------------------------ CLI

const defaultLibrary = createWorkflowLibrary();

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
    stdout.write('no workflows in the library\n');
    return;
  }
  for (const w of items) {
    const hash = w.latest ? w.latest.hash.slice(0, 10) : '-';
    stdout.write(`${w.name.padEnd(24)} ${String(w.kind).padEnd(4)} ${w.state.padEnd(10)} ${hash}  ${w.source}\n`);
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
  // Marking content as reviewed or trusted is a human act. A guardrail, not a
  // sandbox: see docs/wiki/approvals.md.
  if ((sub === 'verify' || sub === 'trust') && (deps.env || process.env).ROOSTR_WORKER) {
    stderr.write(`roostr workflows ${sub}: refused inside a worker (ROOSTR_WORKER is set); a person must run it\n`);
    return 4;
  }
  try {
    if (sub === 'import') {
      const value = lib.importWorkflow(positional[0], {
        subdir: positional[1] || flags.subdir,
        actor: flags.actor || 'cli',
        maxBytes: flags['max-bytes'],
        replace: Boolean(flags.replace),
      });
      if (value && typeof value.then === 'function') {
        return value.then((out) => {
          if (flags.json) {
            stdout.write(JSON.stringify({ name: out.workflow.name, hash: out.revision.hash, kind: out.workflow.kind, state: out.workflow.state }, null, 2) + '\n');
          } else {
            stdout.write(`${out.workflow.name} ${out.revision.hash} ${out.workflow.kind} ${out.workflow.state}${out.existing ? ' (already imported)' : ''}\n`);
          }
          return 0;
        }, (e) => {
          stderr.write(`roostr workflows: ${e.message}\n`);
          return 1;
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
    if (sub === 'list') {
      const items = lib.list();
      if (flags.json) stdout.write(JSON.stringify({ workflows: items }, null, 2) + '\n');
      else printList(items, stdout);
      return 0;
    }
  } catch (e) {
    stderr.write(`roostr workflows: ${e.message}\n`);
    return 1;
  }
  stderr.write(`roostr workflows: unknown subcommand ${sub}\n${USAGE}\n`);
  return 2;
}

module.exports = {
  USAGE,
  VALID_KINDS,
  MAX_BYTES,
  HARD_MAX_BYTES,
  validateDag,
  createWorkflowLibrary,
  unifiedDiff,
  main,
  defaultLibrary,
};

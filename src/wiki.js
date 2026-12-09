'use strict';
// `roostr wiki init [--dir <repo>] [--json]`
// `roostr wiki lint [--dir <repo>] [--json]`
//
// Every repo gets a small, interlinked wiki at docs/wiki/. init scaffolds the
// index, the conventions page and the two steering pointers. lint is the
// deterministic, offline gate: dead relative links, backticked repo paths that
// no longer exist, pages missing from the index, and pages with no date.
//
// The conventions page is adapted from roostr's own docs/wiki/conventions.md,
// with repo-specific links removed so a fresh scaffold lints clean.

const fs = require('node:fs');
const path = require('node:path');

const WIKI_DIR = path.join('docs', 'wiki');
const INDEX_FILE = 'index.md';
const CONVENTIONS_FILE = 'conventions.md';

// The keeper is a cheap docs worker the queue names, not a hard-coded model:
// dispatch routes it through the same kind=docs recommendation as any task.
const KEEPER_KIND = 'docs';
const KEEPER_EFFORT = 'low';

// Dependency manifests whose churn never changes what the wiki should say.
const LOCKFILES = new Set([
  'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml',
  'bun.lock', 'bun.lockb', 'Cargo.lock', 'Gemfile.lock', 'composer.lock',
  'poetry.lock', 'Pipfile.lock', 'go.sum', 'flake.lock',
]);

const AGENTS_POINTER = [
  '- **Read before exploring:** `docs/wiki/index.md`. It maps every subsystem, decision and',
  '  runbook. Update the page you made stale, following `docs/wiki/conventions.md`.',
];

function today() {
  return new Date().toISOString().slice(0, 10);
}

function conventionsTemplate(date = today()) {
  return [
    '# Wiki conventions',
    '',
    'Adapted from mattpocock/skills `writing-for-agents` and `chief-of-staff` (MIT). Written',
    `${date}.`,
    '',
    '## Shape',
    '',
    '- `index.md` lists every page with a link and one line saying **when to read it**, grouped',
    '  by category. A page missing from the index does not exist for the next agent.',
    '- One page covers one thing: a subsystem, a decision, a runbook, a recurring problem.',
    '  Split a page when it covers two.',
    '- Link related pages to each other. Link to code by path and line, not by pasting it.',
    '',
    '## Writing history, not the present',
    '',
    `- Date every claim that can go stale: "As of ${date}, dispatch builds the prompt at the`,
    '  cited path and line." A dated claim tells the reader how far to trust it.',
    '- When something changes, add the new state with its date and keep one line saying what it',
    '  replaced. Do not silently overwrite.',
    '- One home per fact. Everywhere else links to it.',
    '',
    '## Pointers (the one line that decides if a page gets read)',
    '',
    '- Front-load the trigger: "Read before changing approvals" beats "Approvals overview".',
    '- One trigger per distinct case; do not list synonyms.',
    '- Anything always loaded (AGENTS.md, skill descriptions) costs context every turn. Keep it',
    '  to pointers; depth goes in pages.',
    '',
    '## What does not belong here',
    '',
    '- Machine names, private hosts, personal names, secrets.',
    '- Task-by-task progress logs: those live in the orchestration reports.',
    '- Anything the code or `git log` already states plainly.',
    '',
    '## Upkeep',
    '',
    '- `roostr wiki lint` checks dead links, pages citing deleted paths and pages missing from',
    '  the index.',
    '- After a task batch merges, the orchestrator dispatches a wiki keeper scoped to the merged',
    '  diff.',
    '',
  ].join('\n');
}

function indexTemplate(date = today()) {
  return [
    '# Wiki',
    '',
    'Start here. One page per thing; every claim is dated and cites a path or commit. If a',
    'page disagrees with the code, the code wins: fix the page and say when you did.',
    '',
    'Rules for writing pages: [conventions.md](conventions.md).',
    '',
    '## Pages',
    '',
    '- [conventions.md](conventions.md): how to write and keep a page. Read before adding one.',
    '',
    `Written ${date}.`,
    '',
  ].join('\n');
}

function helpText() {
  return [
    'usage: roostr wiki init [--dir <path>] [--json]',
    '       roostr wiki lint [--dir <path>] [--json]',
    '',
    'init writes docs/wiki/index.md, docs/wiki/conventions.md, an AGENTS.md pointer and',
    'CLAUDE.md (@AGENTS.md) when absent, and is safe to run twice.',
    '',
    'lint exits non-zero on dead relative markdown links, backticked repo paths that no',
    'longer exist, and pages missing from index.md. Pages with no YYYY-MM-DD date warn',
    'only.',
    '',
    'flags:',
    '  --dir <path>  the repository (default: the current directory)',
    '  --json        emit the result as JSON',
    '  -h, --help    show this help',
  ].join('\n');
}

// -----------------------------------------------------------------------------
// Wiki keeper scope: which merged paths need the docs worker
// -----------------------------------------------------------------------------

function normalizeRepoPath(rel) {
  return String(rel || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function isLockfile(rel) {
  const base = normalizeRepoPath(rel).split('/').pop() || '';
  return LOCKFILES.has(base);
}

// A path the keeper never needs to see: tests, the wiki itself, task reports
// and lockfiles. Anything else, code or top-level docs, can make a page stale.
function isWikiExempt(rel) {
  const p = normalizeRepoPath(rel);
  if (!p) return false;
  if (p === 'docs/wiki' || p.startsWith('docs/wiki/')) return true;
  if (p.startsWith('docs/orchestration/reports/')) return true;
  if (p === 'test' || p.startsWith('test/')) return true;
  if (p === 'tests' || p.startsWith('tests/')) return true;
  return isLockfile(p);
}

// The skip rule: no touched paths, or every touched path is exempt, means the
// merge cannot have changed what the wiki should say.
function keeperNeeded(touched) {
  const list = Array.isArray(touched)
    ? touched.map((p) => normalizeRepoPath(p)).filter(Boolean)
    : [];
  if (!list.length) return false;
  return list.some((p) => !isWikiExempt(p));
}

function keeperTaskId(date, seq) {
  const compact = String(date || today()).replace(/-/g, '');
  const n = Number.isFinite(Number(seq)) && Number(seq) > 0 ? Math.floor(Number(seq)) : 1;
  return `wiki-keeper-${compact}-${n}`;
}

// The brief is the keeper's whole instruction set: pages per the conventions,
// dated claims, cited paths, the lint gate, and an explicit code boundary.
function keeperBrief({ id, ids = [], reports = {}, touched = [], date = today() } = {}) {
  const lines = [];
  lines.push(`# Wiki keeper: ${id || 'post-merge wiki update'}`);
  lines.push('');
  lines.push(`Queued automatically on ${date} after a task batch merged.`);
  lines.push('');
  lines.push('Update or add pages under `docs/wiki/` so they match the merged changes, following');
  lines.push('`docs/wiki/conventions.md`. Date every claim and cite the path or commit it came from.');
  lines.push('Run `roostr wiki lint` and make it pass. Never touch code or tests.');
  lines.push('');
  lines.push('## Merged tasks');
  lines.push('');
  if (!ids.length) lines.push('- (none)');
  for (const taskId of ids) {
    const report = reports[taskId];
    lines.push(`- \`${taskId}\`${report ? ` -> ${report}` : ''}`);
  }
  lines.push('');
  lines.push('## Touched paths');
  lines.push('');
  if (!touched.length) lines.push('- (none)');
  for (const p of touched) lines.push(`- \`${p}\``);
  lines.push('');
  lines.push('## Rules');
  lines.push('');
  lines.push('- One page per subsystem, decision, runbook or recurring problem; keep `index.md` linking every page.');
  lines.push('- Date every claim that can go stale and cite the path it came from; write history, not the present.');
  lines.push('- Run `roostr wiki lint`; it must pass before the report.');
  lines.push('- Do not edit code or tests; this keeper only writes `docs/wiki/`.');
  lines.push('');
  lines.push('WIKI_KEEPER_DONE');
  return lines.join('\n');
}


function flagValue(args, name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

function writeIfMissing(file, content, result) {
  const rel = path.basename(file);
  if (fs.existsSync(file)) {
    result.kept.push(rel);
    return false;
  }
  fs.writeFileSync(file, content, 'utf8');
  result.created.push(rel);
  return true;
}

// The pointer is two lines so it stays cheap in an always-loaded file. A repo
// that already mentions the wiki index keeps whatever wording it has.
function withAgentsPointer(text) {
  if (text.includes('docs/wiki/index.md')) return null;
  const block = AGENTS_POINTER.join('\n');
  if (!text.trim()) return block + '\n';
  return text.replace(/\s+$/, '') + '\n\n' + block + '\n';
}

function runInit(argv = [], opts = {}) {
  if (argv.includes('-h') || argv.includes('--help')) {
    process.stdout.write(helpText() + '\n');
    return 0;
  }
  const json = argv.includes('--json');
  const dir = path.resolve(flagValue(argv, '--dir') || opts.dir || process.cwd());
  const date = opts.date || today();

  const result = {
    dir,
    wiki: path.join(dir, WIKI_DIR),
    created: [],
    kept: [],
    agents: null,
    claude: null,
  };

  try {
    if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
      throw new Error(`not a directory: ${dir}`);
    }
    const wikiDir = path.join(dir, WIKI_DIR);
    fs.mkdirSync(wikiDir, { recursive: true });

    writeIfMissing(path.join(wikiDir, INDEX_FILE), indexTemplate(date), result);
    writeIfMissing(path.join(wikiDir, CONVENTIONS_FILE), conventionsTemplate(date), result);

    const agentsFile = path.join(dir, 'AGENTS.md');
    if (fs.existsSync(agentsFile)) {
      const next = withAgentsPointer(fs.readFileSync(agentsFile, 'utf8'));
      if (next === null) {
        result.agents = 'kept';
      } else {
        fs.writeFileSync(agentsFile, next, 'utf8');
        result.agents = 'appended';
      }
    } else {
      fs.writeFileSync(agentsFile, AGENTS_POINTER.join('\n') + '\n', 'utf8');
      result.agents = 'created';
    }

    const claudeFile = path.join(dir, 'CLAUDE.md');
    if (fs.existsSync(claudeFile)) {
      result.claude = 'kept';
    } else {
      fs.writeFileSync(claudeFile, '@AGENTS.md\n', 'utf8');
      result.claude = 'created';
    }
  } catch (e) {
    process.stderr.write(`roostr wiki init: ${e.message}\n`);
    return 1;
  }

  if (json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else {
    const lines = [`roostr wiki init: ${result.dir}`];
    if (result.created.length) lines.push(`  created ${result.created.map((f) => path.join(WIKI_DIR, f)).join(', ')}`);
    if (result.kept.length) lines.push(`  kept ${result.kept.join(', ')}`);
    lines.push(`  AGENTS.md: ${result.agents}`);
    lines.push(`  CLAUDE.md: ${result.claude}`);
    process.stdout.write(lines.join('\n') + '\n');
  }
  return 0;
}

function walkMarkdown(root) {
  const out = [];
  if (!fs.existsSync(root)) return out;
  const stack = [root];
  while (stack.length) {
    const cur = stack.pop();
    const entries = fs.readdirSync(cur, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile() && entry.name.endsWith('.md')) out.push(full);
    }
  }
  return out.sort();
}

// Fenced blocks and inline code are examples, not links.
function stripLinkCode(text) {
  return String(text)
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`\n]*`/g, '');
}

function extractLinks(text) {
  const links = [];
  const re = /\[[^\]]*\]\(\s*([^)\s]+)(?:\s+["'][^"']*["'])?\s*\)/g;
  let m;
  while ((m = re.exec(text))) links.push(m[1]);
  return links;
}

function extractCodeSpans(text) {
  const spans = [];
  const re = /`([^`\n]+)`/g;
  let m;
  while ((m = re.exec(text))) spans.push(m[1]);
  return spans;
}

function isRemoteTarget(target) {
  if (!target) return true;
  if (target.startsWith('#') || target.startsWith('//') || target.startsWith('/')) return true;
  if (target.startsWith('~')) return true;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) return true;
  return false;
}

function linkTarget(target) {
  let clean = target.split('#')[0].split('?')[0];
  if (clean.startsWith('<') && clean.endsWith('>')) clean = clean.slice(1, -1);
  try {
    clean = decodeURIComponent(clean);
  } catch {
    // Keep the raw target when it is not valid percent-encoding.
  }
  return clean;
}

// Conventional project directories count as repo paths even before the first
// file lands in them, so `src/x.js` in a fresh repo is still a dead reference.
// Anything else needs its first segment to exist, which keeps references to
// other repos and bare module names out of the gate.
const KNOWN_DIRS = new Set([
  '.github', 'app', 'apps', 'assets', 'bin', 'client', 'cmd', 'config', 'configs',
  'db', 'doc', 'docs', 'examples', 'integration', 'integrations', 'internal', 'lib',
  'migrations', 'packages', 'pkg', 'plugin', 'plugins', 'public', 'scripts', 'server',
  'src', 'static', 'test', 'tests', 'tools', 'web',
]);

// A backticked path only counts when it looks like one of this repo's paths.
function backtickTarget(dir, raw) {
  const text = String(raw).trim();
  if (!text || /\s/.test(text)) return null;
  if (isRemoteTarget(text)) return null;
  if (/[<>{}*?]/.test(text)) return null;

  const lineRef = /:\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*$/.test(text);
  const base = text.replace(/:(\d+)(?:-\d+)?(?:,\d+(?:-\d+)?)*$/, '');
  const hasSlash = base.includes('/');
  if (!hasSlash && !lineRef) return null;

  let first = base.split('/')[0];
  if (first === '.') first = base.split('/')[1] || '';
  if (!first || first === '..') return null;

  if (hasSlash) {
    const firstAbs = path.join(dir, first);
    if (!KNOWN_DIRS.has(first) && !fs.existsSync(firstAbs)) return null;
  }

  const abs = path.resolve(dir, base);
  if (abs !== dir && !abs.startsWith(dir + path.sep)) return null;
  return { raw: text, target: base, exists: fs.existsSync(abs) };
}

function relativeTo(root, file) {
  return path.relative(root, file).split(path.sep).join('/');
}

function lintWiki(dir) {
  const root = path.resolve(dir);
  const wikiDir = path.join(root, WIKI_DIR);
  if (!fs.existsSync(wikiDir) || !fs.statSync(wikiDir).isDirectory()) {
    throw new Error(`no ${WIKI_DIR} directory in ${root}`);
  }

  const pages = walkMarkdown(wikiDir);
  const errors = [];
  const warnings = [];
  let linksChecked = 0;
  let pathsChecked = 0;

  const indexFile = path.join(wikiDir, INDEX_FILE);
  const linkedFromIndex = new Set();

  for (const file of pages) {
    const text = fs.readFileSync(file, 'utf8');
    const rel = relativeTo(root, file);
    const linkText = stripLinkCode(text);

    for (const target of extractLinks(linkText)) {
      if (isRemoteTarget(target)) continue;
      const clean = linkTarget(target);
      if (!clean) continue;
      linksChecked += 1;
      const abs = path.resolve(path.dirname(file), clean);
      if (!fs.existsSync(abs)) {
        errors.push(`${rel}: relative link does not resolve: ${target}`);
      } else if (file === indexFile) {
        linkedFromIndex.add(abs);
      }
    }

    for (const span of extractCodeSpans(text)) {
      const found = backtickTarget(root, span);
      if (!found) continue;
      pathsChecked += 1;
      if (!found.exists) errors.push(`${rel}: backticked path does not exist: ${found.raw}`);
    }

    if (!/\b\d{4}-\d{2}-\d{2}\b/.test(text)) {
      warnings.push(`${rel}: page has no YYYY-MM-DD date`);
    }
  }

  if (!fs.existsSync(indexFile)) {
    errors.push(`${WIKI_DIR}/${INDEX_FILE}: missing index page`);
  } else {
    for (const file of pages) {
      if (file === indexFile) continue;
      if (!linkedFromIndex.has(path.resolve(file))) {
        errors.push(`${relativeTo(root, file)}: page is not linked from ${INDEX_FILE}`);
      }
    }
  }

  return {
    dir: root,
    wiki: wikiDir,
    ok: errors.length === 0,
    pages: pages.map((page) => relativeTo(root, page)),
    linksChecked,
    pathsChecked,
    errors,
    warnings,
  };
}

function runLint(argv = [], opts = {}) {
  if (argv.includes('-h') || argv.includes('--help')) {
    process.stdout.write(helpText() + '\n');
    return 0;
  }
  const json = argv.includes('--json');
  const dir = path.resolve(flagValue(argv, '--dir') || opts.dir || process.cwd());

  let result;
  try {
    result = lintWiki(dir);
  } catch (e) {
    process.stderr.write(`roostr wiki lint: ${e.message}\n`);
    return 1;
  }

  if (json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else {
    const lines = [`roostr wiki lint: ${result.dir}`];
    lines.push(`  checked ${result.pages.length} pages, ${result.linksChecked} links, ${result.pathsChecked} paths`);
    for (const warning of result.warnings) lines.push(`  WARN ${warning}`);
    for (const error of result.errors) lines.push(`  FAIL ${error}`);
    if (result.ok) lines.push('  ok');
    else lines.push(`  ${result.errors.length} error(s)`);
    process.stdout.write(lines.join('\n') + '\n');
  }
  return result.ok ? 0 : 1;
}

function main(argv = []) {
  const sub = argv[0];
  if (!sub || sub === '-h' || sub === '--help') {
    process.stdout.write(helpText() + '\n');
    return sub ? 0 : 2;
  }
  if (sub === 'init') return runInit(argv.slice(1));
  if (sub === 'lint') return runLint(argv.slice(1));
  process.stderr.write(`roostr wiki: unknown command ${sub}\n${helpText()}\n`);
  return 2;
}

module.exports = {
  WIKI_DIR,
  INDEX_FILE,
  CONVENTIONS_FILE,
  AGENTS_POINTER,
  KEEPER_KIND,
  KEEPER_EFFORT,
  LOCKFILES,
  conventionsTemplate,
  indexTemplate,
  withAgentsPointer,
  isLockfile,
  isWikiExempt,
  keeperNeeded,
  keeperTaskId,
  keeperBrief,
  lintWiki,
  runInit,
  runLint,
  main,
  helpText,
};

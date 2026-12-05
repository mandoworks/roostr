'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const wiki = require('../src/wiki');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-wiki-'));

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function makeRepo(name) {
  return fs.mkdtempSync(path.join(tmpRoot, name));
}

function capture(fn) {
  const out = process.stdout.write;
  const err = process.stderr.write;
  let stdout = '';
  let stderr = '';
  process.stdout.write = (chunk) => { stdout += chunk; return true; };
  process.stderr.write = (chunk) => { stderr += chunk; return true; };
  try {
    const code = fn();
    return { code, stdout, stderr };
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
}

function snapshot(dir) {
  const files = {};
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      const rel = path.relative(dir, full).split(path.sep).join('/');
      if (entry.isDirectory()) stack.push(full);
      else files[rel] = fs.readFileSync(full, 'utf8');
    }
  }
  return files;
}

function write(dir, rel, text) {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
  return file;
}

function scaffold(name) {
  const dir = makeRepo(name);
  const { code } = capture(() => wiki.runInit(['--dir', dir, '--json']));
  assert.equal(code, 0);
  return dir;
}

function addPage(dir, name, body) {
  write(dir, path.join('docs', 'wiki', name), `# ${name}\n\n${body}\n`);
  const index = path.join(dir, 'docs', 'wiki', 'index.md');
  const text = fs.readFileSync(index, 'utf8');
  fs.writeFileSync(index, `${text.trimEnd()}\n\n- [${name}](${name}): test page.\n`, 'utf8');
}

test('wiki init creates the scaffold, the AGENTS pointer and CLAUDE.md', () => {
  const dir = makeRepo('init-fresh-');
  const { code, stdout } = capture(() => wiki.runInit(['--dir', dir, '--json']));
  assert.equal(code, 0);
  const result = JSON.parse(stdout);

  assert.equal(result.created.includes('index.md'), true);
  assert.equal(result.created.includes('conventions.md'), true);
  assert.equal(result.agents, 'created');
  assert.equal(result.claude, 'created');

  const index = fs.readFileSync(path.join(dir, 'docs', 'wiki', 'index.md'), 'utf8');
  const conventions = fs.readFileSync(path.join(dir, 'docs', 'wiki', 'conventions.md'), 'utf8');
  const agents = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');

  assert.match(index, /\[conventions\.md\]\(conventions\.md\)/);
  assert.match(conventions, /^# Wiki conventions/m);
  assert.match(conventions, /## Writing history, not the present/);
  assert.match(agents, /docs\/wiki\/index\.md/);
  assert.equal(agents.split('\n').filter((line) => line.trim()).length, 2);
  assert.equal(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), '@AGENTS.md\n');
});

test('wiki init is idempotent on a second run', () => {
  const dir = makeRepo('init-twice-');
  const first = capture(() => wiki.runInit(['--dir', dir, '--json']));
  assert.equal(first.code, 0);
  const before = snapshot(dir);

  const second = capture(() => wiki.runInit(['--dir', dir, '--json']));
  assert.equal(second.code, 0);
  const result = JSON.parse(second.stdout);
  assert.deepEqual(result.created, []);
  assert.equal(result.agents, 'kept');
  assert.equal(result.claude, 'kept');
  assert.deepEqual(snapshot(dir), before);
});

test('wiki init appends one pointer and keeps an existing CLAUDE.md', () => {
  const dir = makeRepo('init-existing-');
  write(dir, 'AGENTS.md', '# Agent rules\n\nBe kind.\n');
  write(dir, 'CLAUDE.md', '# Custom\n');

  const { code } = capture(() => wiki.runInit(['--dir', dir]));
  assert.equal(code, 0);

  const agents = fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8');
  assert.match(agents, /^# Agent rules\n\nBe kind\.\n\n- \*\*Read before exploring:\*\*/);
  assert.equal(agents.match(/docs\/wiki\/index\.md/g).length, 1);
  assert.equal(fs.readFileSync(path.join(dir, 'CLAUDE.md'), 'utf8'), '# Custom\n');

  const before = snapshot(dir);
  capture(() => wiki.runInit(['--dir', dir]));
  assert.deepEqual(snapshot(dir), before);
});

test('wiki init keeps pages that already exist', () => {
  const dir = makeRepo('init-kept-pages-');
  write(dir, path.join('docs', 'wiki', 'index.md'), '# Custom index\n');
  write(dir, path.join('docs', 'wiki', 'conventions.md'), '# Custom conventions\n');

  const { code, stdout } = capture(() => wiki.runInit(['--dir', dir, '--json']));
  assert.equal(code, 0);
  const result = JSON.parse(stdout);
  assert.deepEqual(result.created, []);
  assert.equal(fs.readFileSync(path.join(dir, 'docs', 'wiki', 'index.md'), 'utf8'), '# Custom index\n');
  assert.equal(fs.readFileSync(path.join(dir, 'docs', 'wiki', 'conventions.md'), 'utf8'), '# Custom conventions\n');
});

test('wiki lint passes a freshly initialised scaffold', () => {
  const dir = scaffold('lint-clean-');
  const result = wiki.lintWiki(dir);
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.pages.length, 2);
});

test('wiki lint flags a relative markdown link that does not resolve', () => {
  const dir = scaffold('lint-dead-link-');
  addPage(dir, 'page.md', 'As of 2026-12-05, see [gone](gone.md).');
  const result = wiki.lintWiki(dir);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes('relative link does not resolve: gone.md')));
});

test('wiki lint skips remote, absolute, anchor and code links', () => {
  const dir = scaffold('lint-skip-links-');
  addPage(dir, 'page.md', [
    'As of 2026-12-05.',
    '',
    '- [site](https://example.com/missing)',
    '- [absolute](/missing)',
    '- [anchor](#somewhere)',
    '',
    '```md',
    '[fenced](missing.md)',
    '```',
    '',
    'Inline `[code](missing.md)` is an example.',
  ].join('\n'));
  const result = wiki.lintWiki(dir);
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
});

test('wiki lint flags dead backticked repo paths, including line references', () => {
  const dir = scaffold('lint-dead-path-');
  write(dir, path.join('src', 'keep.js'), 'module.exports = {};\n');
  addPage(dir, 'page.md', [
    'As of 2026-12-05.',
    '',
    'Dead: `src/gone.js` and `src/gone.js:120`.',
    'Alive: `src/keep.js:10`.',
  ].join('\n'));

  const result = wiki.lintWiki(dir);
  assert.equal(result.ok, false);
  assert.equal(result.errors.filter((e) => e.includes('backticked path does not exist')).length, 2);
  assert.ok(result.errors.some((e) => e.includes('src/gone.js')));
  assert.ok(!result.errors.some((e) => e.includes('src/keep.js')));
});

test('wiki lint flags a conventional repo path before its directory exists', () => {
  const dir = scaffold('lint-no-src-');
  addPage(dir, 'page.md', 'As of 2026-12-05, see `src/missing.js` and `src/missing.js:7`.');
  const result = wiki.lintWiki(dir);
  assert.equal(result.ok, false);
  assert.equal(result.errors.filter((e) => e.includes('backticked path does not exist')).length, 2);
});

test('wiki lint ignores foreign repos, globs, home paths and bare filenames', () => {
  const dir = scaffold('lint-foreign-');
  addPage(dir, 'page.md', [
    'As of 2026-12-05.',
    '',
    'Other repo: `other-repo/file.js`. Globs: `docs/orchestration/*tasks.json`.',
    'Home: `~/.roostr/`. Absolute: `/usr/local/bin`. Bare: `registry.js`.',
  ].join('\n'));
  const result = wiki.lintWiki(dir);
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
});

test('wiki lint flags a page that is not linked from index.md', () => {
  const dir = scaffold('lint-unlinked-');
  write(dir, path.join('docs', 'wiki', 'orphan.md'), '# Orphan\n\n2026-12-05.\n');
  const result = wiki.lintWiki(dir);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes('page is not linked from index.md')));
});

test('wiki lint warns but exits zero on a page with no date', () => {
  const dir = scaffold('lint-no-date-');
  addPage(dir, 'undated.md', 'No date on this page.');
  const result = wiki.lintWiki(dir);
  assert.equal(result.ok, true);
  assert.equal(result.errors.length, 0);
  assert.equal(result.warnings.length, 1);
  assert.ok(result.warnings[0].includes('no YYYY-MM-DD date'));

  const { code } = capture(() => wiki.runLint(['--dir', dir]));
  assert.equal(code, 0);
});

test('wiki lint exits non-zero when there is no docs/wiki directory', () => {
  const dir = makeRepo('lint-missing-');
  const { code, stderr } = capture(() => wiki.runLint(['--dir', dir]));
  assert.equal(code, 1);
  assert.match(stderr, /no docs\/wiki directory/);
});

test('wiki lint --json reports errors and a non-zero code', () => {
  const dir = scaffold('lint-json-');
  write(dir, path.join('docs', 'wiki', 'orphan.md'), '# Orphan\n\n2026-12-05.\n');
  const { code, stdout } = capture(() => wiki.runLint(['--dir', dir, '--json']));
  assert.equal(code, 1);
  const result = JSON.parse(stdout);
  assert.equal(result.ok, false);
  assert.ok(result.errors.length > 0);
});

test('wiki main dispatches init and lint', () => {
  const dir = makeRepo('main-');
  const init = capture(() => wiki.main(['init', '--dir', dir]));
  assert.equal(init.code, 0);
  const lint = capture(() => wiki.main(['lint', '--dir', dir]));
  assert.equal(lint.code, 0);
  const unknown = capture(() => wiki.main(['nope']));
  assert.equal(unknown.code, 2);
});

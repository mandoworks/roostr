'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-skill-library-'));
const saved = {
  HOME: process.env.HOME,
  STATE_DIR: process.env.ROOSTR_STATE_DIR,
  INDEX: process.env.ROOSTR_SKILLS_INDEX,
  ROOTS: process.env.ROOSTR_SKILLS_ROOTS,
  TASKS: process.env.ROOSTR_TASKS_FILE,
};
process.env.HOME = root;
process.env.ROOSTR_STATE_DIR = path.join(root, 'state');
process.env.ROOSTR_SKILLS_INDEX = path.join(root, 'state', 'skills-index.json');
delete process.env.ROOSTR_SKILLS_ROOTS;

const skillLibrary = require('../src/skill-library');
const skillsIndex = require('../src/skills-index');

function makeLibrary(label) {
  const dir = path.join(root, `lib-${label}`);
  return { dir, lib: skillLibrary.createLibrary({ dir }) };
}

// The default library resolves HOME/.roostr, which is what buildIndex reads.
function makeHomeLibrary() {
  return skillLibrary.createLibrary({ dir: path.join(root, '.roostr') });
}

function writeSkill(base, name, { body = 'Body.\n', description = 'A test skill.', tags = '' } = {}) {
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n${tags ? `tags: ${tags}\n` : ''}---\n\n${body}`
  );
  return dir;
}

function writeTasks(doc) {
  const file = path.join(root, `tasks-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(file, JSON.stringify(doc, null, 2));
  process.env.ROOSTR_TASKS_FILE = file;
  return file;
}

// A stub git that materialises the requested subtree in the clone dest.
function gitStub(files = { 'SKILL.md': '---\nname: url-skill\ndescription: From URL.\n---\n\nBody.\n' }) {
  return (bin, args, opts, cb) => {
    if (args[0] === 'clone') {
      const dest = args[args.length - 1];
      for (const [rel, content] of Object.entries(files)) {
        const full = path.join(dest, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
      }
      return cb(null, '', '');
    }
    if (args.includes('rev-parse')) return cb(null, `${'a'.repeat(40)}\n`, '');
    if (args.includes('checkout')) return cb(null, '', '');
    if (args.includes('ls-files')) return cb(null, '100644 blob deadbeef\tSKILL.md\n', '');
    return cb(null, '', '');
  };
}

test.after(() => {
  const names = {
    HOME: 'HOME', STATE_DIR: 'ROOSTR_STATE_DIR', INDEX: 'ROOSTR_SKILLS_INDEX',
    ROOTS: 'ROOSTR_SKILLS_ROOTS', TASKS: 'ROOSTR_TASKS_FILE',
  };
  for (const [key, envName] of Object.entries(names)) {
    const value = saved[key];
    if (value === undefined) delete process.env[envName];
    else process.env[envName] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

test('local import copies, hashes and leaves the revision unverified', async () => {
  const { dir, lib } = makeLibrary('local');
  const source = writeSkill(path.join(root, 'src-local'), 'docs-writer');
  const out = await lib.importSkill(source, { actor: 'pio' });
  assert.equal(out.skill.name, 'docs-writer');
  assert.equal(out.skill.state, 'unverified');
  assert.match(out.revision.hash, /^[0-9a-f]{64}$/);
  const pointer = lib.pointer(out.revision);
  assert.ok(pointer.startsWith(path.join(fs.realpathSync(dir), 'skills')));
  assert.ok(fs.existsSync(pointer));
  assert.equal(fs.readFileSync(pointer, 'utf8').includes('docs-writer'), true);
  const mode = fs.statSync(lib.libraryFile()).mode & 0o777;
  assert.equal(mode, 0o600);
  assert.ok(fs.readdirSync(out.revision.path).length >= 1);
});

test('URL import pins HEAD and copies only the subdirectory', async () => {
  const { lib } = makeLibrary('url');
  const calls = [];
  const stub = (bin, args, opts, cb) => {
    calls.push(args.slice());
    return gitStub({
      'skills/one/SKILL.md': '---\nname: url-skill\ndescription: From URL.\n---\n\nBody.\n',
      'README.md': 'root\n',
    })(bin, args, opts, cb);
  };
  const libGit = skillLibrary.createLibrary({ dir: path.join(root, 'lib-url-git'), execFile: stub });
  const out = await libGit.importSkill('https://example.com/repo.git#skills/one', { actor: 'pio' });
  assert.equal(out.skill.name, 'url-skill');
  assert.equal(out.skill.source, 'https://example.com/repo.git');
  assert.equal(fs.existsSync(path.join(out.revision.path, 'SKILL.md')), true);
  assert.equal(fs.existsSync(path.join(out.revision.path, 'README.md')), false);
  assert.ok(calls.some((c) => c[0] === 'clone' && c.includes('--no-checkout')));
  assert.ok(calls.some((c) => c.includes('checkout')));
  assert.ok(lib);
});

test('http URLs and ssh remotes are rejected', () => {
  const { lib } = makeLibrary('schemes');
  assert.throws(() => lib.parseImportSpec('http://example.com/x'), /https/);
  assert.throws(() => lib.parseImportSpec('git@example.com:x/y.git'), /https/);
});

test('a SKILL.md over 8 KB imports without a flag', async () => {
  const { lib } = makeLibrary('size');
  const source = writeSkill(path.join(root, 'src-size'), 'big-skill', { body: 'x'.repeat(9000) });
  const out = await lib.importSkill(source);
  assert.ok(out.revision.bytes > 8192);
  assert.equal(out.revision.maxBytes, 65536);
});

test('a SKILL.md over the 64 KB hard cap is rejected', async () => {
  const { lib } = makeLibrary('size-hard');
  const source = writeSkill(path.join(root, 'src-size-hard'), 'huge-skill', { body: 'x'.repeat(70000) });
  await assert.rejects(() => lib.importSkill(source), /over the 65536 byte limit/);
  assert.equal(lib.queue().length, 0);
});

test('maxBytes raises the gate for one import and is recorded', async () => {
  const { lib } = makeLibrary('size-raised');
  const source = writeSkill(path.join(root, 'src-size-raised'), 'big-skill-raised', { body: 'x'.repeat(9000) });
  const out = await lib.importSkill(source, { maxBytes: 32768 });
  assert.equal(out.revision.maxBytes, 32768);
  assert.ok(out.revision.bytes > 8192);
  const size = out.revision.checks.find((c) => c.id === 'size');
  assert.equal(size.ok, true);
  assert.match(size.detail, /\/32768 bytes$/);
});

test('maxBytes above the hard cap is rejected', async () => {
  const { lib } = makeLibrary('size-hard');
  const source = writeSkill(path.join(root, 'src-size-hard'), 'huge-skill', { body: 'x'.repeat(9000) });
  await assert.rejects(() => lib.importSkill(source, { maxBytes: 1000000 }), /hard limit/);
});

test('the same name from another source is a duplicate', async () => {
  const { lib } = makeLibrary('dup');
  const a = writeSkill(path.join(root, 'src-dup-a'), 'dup-skill');
  const b = writeSkill(path.join(root, 'src-dup-b'), 'dup-skill', { body: 'Other.\n' });
  await lib.importSkill(a);
  await assert.rejects(() => lib.importSkill(b), /already exists/);
});

test('a verified library revision wins over a live root of the same name', async () => {
  const lib = makeHomeLibrary();
  const src = writeSkill(path.join(root, 'src-lib-win'), 'lib-win', { body: 'library body\n' });
  const out = await lib.importSkill(src, { actor: 'pio' });
  lib.verify('lib-win', out.revision.hash, { actor: 'pio' });
  const liveRoot = path.join(root, 'live-root-lib-win');
  writeSkill(liveRoot, 'lib-win', { body: 'live body\n'.repeat(50) });
  const built = skillsIndex.buildIndex({ config: { skills: { roots: [liveRoot] } }, warn: () => {} });
  const row = built.skills.find((s) => s.name === 'lib-win');
  assert.equal(row.bytes, fs.statSync(path.join(out.revision.path, 'SKILL.md')).size);
  assert.equal(row.hash, out.revision.hash);
});

test('replace adds another source revision but keeps the old one active', async () => {
  const { lib } = makeLibrary('replace');
  const a = writeSkill(path.join(root, 'src-replace-a'), 'replace-skill');
  const b = writeSkill(path.join(root, 'src-replace-b'), 'replace-skill', { body: 'Other.\n' });
  const first = await lib.importSkill(a, { actor: 'pio' });
  lib.verify('replace-skill', first.revision.hash, { actor: 'pio' });

  const second = await lib.importSkill(b, { actor: 'pio', replace: true });
  assert.notEqual(second.revision.hash, first.revision.hash);
  assert.equal(second.skill.source, b);
  assert.equal(second.revision.state, 'unverified');
  assert.equal(lib.list().find((s) => s.name === 'replace-skill').active.hash, first.revision.hash);

  lib.verify('replace-skill', second.revision.hash, { actor: 'pio' });
  assert.equal(lib.list().find((s) => s.name === 'replace-skill').active.hash, second.revision.hash);
});

test('a symlink escaping the skill directory is rejected', async () => {
  const { lib } = makeLibrary('symlink');
  const outside = path.join(root, 'outside-secret.txt');
  fs.writeFileSync(outside, 'secret\n');
  const source = writeSkill(path.join(root, 'src-symlink'), 'link-skill');
  fs.symlinkSync(outside, path.join(source, 'leak.txt'));
  await assert.rejects(() => lib.importSkill(source), /symlink escapes/);
});

test('a trusted source imports verified, an untrusted one starts unverified', async () => {
  const { lib } = makeLibrary('trust');
  const source = writeSkill(path.join(root, 'src-trust'), 'trusted-skill');
  lib.trust(source);
  const first = await lib.importSkill(source, { actor: 'pio' });
  assert.equal(first.skill.state, 'verified');
  assert.equal(first.revision.state, 'verified');

  lib.untrust(source);
  fs.writeFileSync(path.join(source, 'SKILL.md'), '---\nname: trusted-skill\ndescription: changed\n---\n\nNew.\n');
  const second = await lib.importSkill(source, { actor: 'pio' });
  assert.equal(second.skill.state, 'unverified');
  assert.equal(second.revision.state, 'unverified');
});

test('verify records the actor and note and bulk verifies a batch', async () => {
  const { lib } = makeLibrary('verify');
  const one = await lib.importSkill(writeSkill(path.join(root, 'src-v1'), 'skill-one'));
  const two = await lib.importSkill(writeSkill(path.join(root, 'src-v2'), 'skill-two'));
  const out = lib.verify('skill-one', one.revision.hash, { actor: 'roman', note: 'read the diff' });
  assert.equal(out.revision.state, 'verified');
  assert.equal(out.revision.reviewedBy, 'roman');
  assert.equal(out.revision.reviewNote, 'read the diff');

  const bulk = lib.verifyBulk(['skill-one', 'skill-two'], { actor: 'roman', note: 'batch' });
  assert.deepEqual(bulk.errors, []);
  assert.equal(bulk.verified.length, 2);
  assert.equal(bulk.verified[1].name, 'skill-two');
  assert.equal(lib.queue().length, 0);
  assert.equal(two.revision.state, 'unverified');
});

test('disable removes the skill from the index and enable restores it', async () => {
  const lib = makeHomeLibrary();
  const imported = await lib.importSkill(writeSkill(path.join(root, 'src-disable'), 'indexed-skill'));
  lib.verify('indexed-skill', imported.revision.hash, { actor: 'pio' });

  const before = skillsIndex.buildIndex({ warn: () => {} });
  assert.ok(before.skills.some((s) => s.name === 'indexed-skill'));
  lib.disable('indexed-skill');
  const after = skillsIndex.buildIndex({ warn: () => {} });
  assert.ok(!after.skills.some((s) => s.name === 'indexed-skill'));
  lib.enable('indexed-skill');
  const restored = skillsIndex.buildIndex({ warn: () => {} });
  assert.ok(restored.skills.some((s) => s.name === 'indexed-skill'));
});

test('a new unverified revision does not replace the verified one in the index', async () => {
  const lib = makeHomeLibrary();
  const source = writeSkill(path.join(root, 'src-pending'), 'pending-skill', { body: 'one\n' });
  const first = await lib.importSkill(source);
  lib.verify('pending-skill', first.revision.hash, { actor: 'pio' });
  fs.writeFileSync(path.join(source, 'SKILL.md'), '---\nname: pending-skill\ndescription: changed\n---\n\ntwo\n');
  const second = await lib.importSkill(source);
  assert.equal(second.revision.state, 'unverified');
  const index = skillsIndex.buildIndex({ warn: () => {} });
  const entry = index.skills.find((s) => s.name === 'pending-skill');
  assert.ok(entry);
  assert.equal(fs.readFileSync(skillsIndex.skillFile(entry), 'utf8').includes('one'), true);
});

test('diff has the unified header and a change hunk', async () => {
  const { lib } = makeLibrary('diff');
  const source = writeSkill(path.join(root, 'src-diff'), 'diff-skill', { body: 'alpha\n' });
  const first = await lib.importSkill(source);
  fs.writeFileSync(path.join(source, 'SKILL.md'), '---\nname: diff-skill\ndescription: A test skill.\n---\n\nbeta\n');
  const second = await lib.importSkill(source);
  const out = lib.diff('diff-skill', second.revision.hash);
  assert.match(out, /^--- a\/diff-skill\/SKILL\.md$/m);
  assert.match(out, /^\+\+\+ b\/diff-skill\/[0-9a-f]{64}\/SKILL\.md$/m);
  assert.match(out, /^@@ /m);
  assert.match(out, /^-alpha$/m);
  assert.match(out, /^\+beta$/m);
  assert.ok(first.revision.hash !== second.revision.hash);
});

test('dry-run prints the exact pointer line for an attached task', async () => {
  const { lib } = makeLibrary('dry');
  const imported = await lib.importSkill(writeSkill(path.join(root, 'src-dry'), 'dry-skill'));
  lib.verify('dry-skill', imported.revision.hash, { actor: 'pio' });
  writeTasks({ version: 1, tasks: [{ id: 'task-a', title: 'A', kind: 'docs', brief: 'b', report: 'r', status: 'pending', skills: ['dry-skill'] }] });
  const out = lib.dryRun('task-a');
  assert.deepEqual(out.lines, [`Skills: read ${path.join(imported.revision.path, 'SKILL.md')} for dry-skill`]);
});

test('a front matter name with path traversal is rejected', async () => {
  const { lib } = makeLibrary('traversal');
  const dir = path.join(root, 'src-traversal', 'evil');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: ../../evil\ndescription: Bad.\n---\n\nBody.\n');
  await assert.rejects(() => lib.importSkill(dir), /invalid skill name/);
});

test('attach respects the three skill cap and the library state', async () => {
  const { lib } = makeLibrary('attach');
  for (const name of ['a-one', 'b-two', 'c-three', 'd-four']) {
    const imported = await lib.importSkill(writeSkill(path.join(root, `src-attach-${name}`), name));
    lib.verify(name, imported.revision.hash, { actor: 'pio' });
  }
  writeTasks({
    version: 1,
    tasks: [
      { id: 'task-b', title: 'B', kind: 'docs', brief: 'b', report: 'r', status: 'pending', skills: ['a-one', 'b-two', 'c-three'] },
      { id: 'task-x', title: 'X', kind: 'docs', brief: 'b', report: 'r', status: 'pending' },
    ],
  });
  assert.throws(() => lib.attach('d-four', 'task-b'), /at most 3/);
  const out = lib.attach('d-four', 'task-x');
  assert.deepEqual(out.skills, ['d-four']);
  // The task file is written only through its lock: a held lock stops attach.
  const lock = `${process.env.ROOSTR_TASKS_FILE}.lock`;
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
  try {
    assert.throws(() => lib.attach('a-one', 'task-x'), /timed out waiting for lock/);
  } finally {
    fs.rmSync(lock, { force: true });
  }
});

test('a changed supporting file is a new unverified revision', async () => {
  const lib = makeHomeLibrary();
  const source = writeSkill(path.join(root, 'src-tree'), 'tree-skill', { body: 'one\n' });
  fs.writeFileSync(path.join(source, 'helper.sh'), 'echo one\n');
  const first = await lib.importSkill(source);
  lib.verify('tree-skill', first.revision.hash, { actor: 'pio' });
  fs.writeFileSync(path.join(source, 'helper.sh'), 'echo two\n');
  const second = await lib.importSkill(source);
  assert.notEqual(second.revision.hash, first.revision.hash);
  assert.equal(second.revision.state, 'unverified');
  assert.match(second.revision.treeHash, /^[0-9a-f]{64}$/);
});

test('skills index and recommend subcommands forward full argv', () => {
  let out = '';
  let err = '';
  const io = {
    stdout: { write: (s) => { out += s; } },
    stderr: { write: (s) => { err += s; } },
  };
  const idxCode = skillLibrary.main(['index', '--json'], io);
  assert.equal(idxCode, 0, err);
  const idxJson = JSON.parse(out);
  assert.equal(typeof idxJson.skills, 'number');

  out = '';
  err = '';
  const recCode = skillLibrary.main(['recommend', '--task', 'orchestrate workers', '--kind', 'tooling', '--json'], io);
  assert.equal(recCode, 0, err);
  const recJson = JSON.parse(out);
  assert.equal(recJson.kind, 'tooling');
  assert.ok(Array.isArray(recJson.skills));

  out = '';
  err = '';
  const lintCode = skillLibrary.main(['lint', '--json'], io);
  assert.ok(lintCode === 0 || lintCode === 1);
  const lintJson = JSON.parse(out);
  assert.equal(typeof lintJson.skills, 'number');
  assert.ok(Array.isArray(lintJson.warnings));
  assert.ok(Array.isArray(lintJson.errors));
});

test('skillLiftStats aggregates runId compliance entries', () => {
  const lib = skillLibrary.defaultLibrary;
  const stats = lib.skillLiftStats([
    { runId: 'run-1', name: 'alpha', read: true },
    { runId: 'run-2', name: 'alpha', read: false },
    { runId: 'run-2', name: 'alpha', read: true },
  ]);
  assert.equal(stats.alpha.runs, 2);
  assert.equal(stats.alpha.reads, 2);
  assert.deepEqual(stats.alpha.runIds, ['run-1', 'run-2']);
});

'use strict';
// Direct tests for the shared content-addressed trust core. The skill and
// workflow libraries wrap this module; these tests pin the core itself:
// import, byte-identical re-import, trust reset on a hash change, disable and
// enable, the 0600 file mode, and serialisation of two concurrent writers.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const managed = require('../src/managed-library');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-managed-library-'));

test.after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function validateFixture(tree) {
  const bytes = fs.readFileSync(path.join(tree.root, 'SKILL.md'));
  const match = /^name:\s*(.+)$/m.exec(bytes.toString('utf8'));
  return {
    name: match ? match[1].trim() : '',
    bytes,
    checks: [{ id: 'readable', ok: true, detail: 'test fixture' }],
    entryFile: 'SKILL.md',
  };
}

function makeLibrary(label) {
  const dir = path.join(tmpRoot, `lib-${label}`);
  const lib = managed.createManagedLibrary({
    dir,
    itemsKey: 'skills',
    noun: 'skill',
    entryFile: 'SKILL.md',
    validate: validateFixture,
  });
  return { dir, lib };
}

function writeSource(label, name, options = {}) {
  const body = options.body === undefined ? 'Body.\n' : options.body;
  const dir = path.join(tmpRoot, `src-${label}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: test fixture\n---\n\n${body}`
  );
  for (const [rel, content] of Object.entries(options.extra || {})) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return dir;
}

function modeOf(file) {
  return fs.statSync(file).mode & 0o777;
}

async function waitFor(check, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for a condition');
}

test('managed-library: import copies bytes, hashes them, and writes 0600 files', async () => {
  const { dir, lib } = makeLibrary('import');
  const source = writeSource('import', 'alpha-skill', { extra: { 'notes.txt': 'note\n' } });

  const out = await lib.importItem(source, { actor: 'tester' });

  assert.equal(out.existing, false);
  assert.equal(out.skill.name, 'alpha-skill');
  assert.equal(out.skill.state, 'unverified');
  assert.equal(out.revision.state, 'unverified');
  assert.match(out.revision.hash, /^[0-9a-f]{64}$/);
  assert.equal(out.revision.bytes, fs.statSync(path.join(source, 'SKILL.md')).size);

  const pointer = lib.pointer(out.revision);
  assert.equal(fs.readFileSync(pointer, 'utf8'), fs.readFileSync(path.join(source, 'SKILL.md'), 'utf8'));
  assert.equal(fs.readFileSync(path.join(out.revision.path, 'notes.txt'), 'utf8'), 'note\n');
  assert.ok(fs.realpathSync(out.revision.path).startsWith(fs.realpathSync(dir)));

  assert.equal(modeOf(lib.resolvedLibraryFile()), 0o600);
  assert.equal(modeOf(pointer), 0o600);
  assert.equal(modeOf(path.join(out.revision.path, 'notes.txt')), 0o600);

  const doc = lib.load();
  assert.equal(doc.skills.length, 1);
  assert.equal(lib.queue().length, 1);
});

test('managed-library: re-importing identical bytes adds no revision', async () => {
  const { lib } = makeLibrary('reimport');
  const source = writeSource('reimport', 'same-skill');

  const first = await lib.importItem(source, { actor: 'tester' });
  const second = await lib.importItem(source, { actor: 'tester' });

  assert.equal(first.existing, false);
  assert.equal(second.existing, true);
  assert.equal(second.revision.hash, first.revision.hash);
  assert.equal(second.revision.createdAt, first.revision.createdAt);

  const item = lib.findItem(lib.load(), 'same-skill');
  assert.equal(item.revisions.length, 1);
  assert.equal(item.state, 'unverified');
  assert.equal(lib.queue().length, 1);
});

test('managed-library: a hash change resets trust to unverified', async () => {
  const { lib } = makeLibrary('hash-change');
  const source = writeSource('hash-change', 'change-skill', { body: 'one\n' });

  const first = await lib.importItem(source, { actor: 'tester' });
  const verified = lib.verify('change-skill', first.revision.hash, {
    actor: 'reviewer',
    note: 'read the diff',
  });
  assert.equal(verified.revision.state, 'verified');
  assert.equal(lib.findItem(lib.load(), 'change-skill').state, 'verified');

  fs.writeFileSync(
    path.join(source, 'SKILL.md'),
    '---\nname: change-skill\ndescription: test fixture\n---\n\ntwo\n'
  );
  const second = await lib.importItem(source, { actor: 'tester' });

  assert.notEqual(second.revision.hash, first.revision.hash);
  assert.equal(second.existing, false);
  assert.equal(second.revision.state, 'unverified');
  assert.equal(second.skill.state, 'unverified');

  const item = lib.findItem(lib.load(), 'change-skill');
  assert.equal(item.revisions.length, 2);
  assert.equal(item.revisions[0].state, 'verified');
  assert.equal(item.revisions[1].state, 'unverified');
  assert.equal(lib.activeRevision(item).hash, first.revision.hash);
  assert.deepEqual(lib.queue().map((row) => row.hash), [second.revision.hash]);
});

test('managed-library: disable hides an item and enable restores its trust state', async () => {
  const { lib } = makeLibrary('toggle');
  const verifiedSource = writeSource('toggle-verified', 'verified-skill');
  const imported = await lib.importItem(verifiedSource, { actor: 'tester' });
  lib.verify('verified-skill', imported.revision.hash, { actor: 'reviewer' });

  const disabled = lib.setEnabled('verified-skill', false);
  assert.equal(disabled.state, 'disabled');
  assert.equal(lib.findItem(lib.load(), 'verified-skill').state, 'disabled');
  assert.equal(lib.queue().length, 0);

  const enabled = lib.setEnabled('verified-skill', true);
  assert.equal(enabled.state, 'verified');
  assert.equal(lib.activeRevision(lib.findItem(lib.load(), 'verified-skill')).hash, imported.revision.hash);

  const pendingSource = writeSource('toggle-pending', 'pending-skill');
  await lib.importItem(pendingSource, { actor: 'tester' });
  lib.setEnabled('pending-skill', false);
  const pendingEnabled = lib.setEnabled('pending-skill', true);
  assert.equal(pendingEnabled.state, 'unverified');

  assert.throws(() => lib.setEnabled('missing-skill', false), /unknown skill: missing-skill/);
});

test('managed-library: two writers serialise on the library lock', async () => {
  const writerScript = path.join(tmpRoot, 'contention-writer.js');
  fs.writeFileSync(writerScript, [
    "'use strict';",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    'const managed = require(process.env.ML_MODULE);',
    '',
    'function sleep(ms) {',
    '  const shared = new Int32Array(new SharedArrayBuffer(4));',
    '  Atomics.wait(shared, 0, 0, ms);',
    '}',
    '',
    'const lib = managed.createManagedLibrary({',
    '  dir: process.env.ML_DIR,',
    "  itemsKey: 'skills',",
    "  noun: 'skill',",
    "  entryFile: 'SKILL.md',",
    '  validate(tree) {',
    "    const bytes = fs.readFileSync(path.join(tree.root, 'SKILL.md'));",
    '    const match = /^name:\\s*(.+)$/m.exec(bytes.toString("utf8"));',
    '    sleep(400);',
    '    return {',
    '      name: match ? match[1].trim() : "",',
    '      bytes,',
    "      checks: [{ id: 'readable', ok: true, detail: 'test fixture' }],",
    "      entryFile: 'SKILL.md',",
    '    };',
    '  },',
    '});',
    '',
    "fs.writeFileSync(process.env.ML_READY, 'ready');",
    'for (let i = 0; i < 500; i += 1) {',
    '  if (fs.existsSync(process.env.ML_GO)) break;',
    '  sleep(10);',
    '}',
    'lib.importItem(process.env.ML_SOURCE, { actor: "writer" }).then(',
    '  () => process.exit(0),',
    '  (e) => { process.stderr.write((e && e.message) || String(e)); process.exit(1); },',
    ');',
    '',
  ].join('\n'));

  const dir = path.join(tmpRoot, 'lib-contention');
  const go = path.join(tmpRoot, 'contention.go');
  const modulePath = path.join(__dirname, '..', 'src', 'managed-library.js');

  function startWriter(source, label) {
    const ready = path.join(tmpRoot, `ready-${label}`);
    const child = spawn(process.execPath, [writerScript], {
      env: {
        ...process.env,
        ML_MODULE: modulePath,
        ML_DIR: dir,
        ML_SOURCE: source,
        ML_READY: ready,
        ML_GO: go,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const exited = new Promise((resolve, reject) => {
      child.on('error', reject);
      child.on('exit', (code) => resolve(code));
    });
    return { child, ready, exited, stderr: () => stderr };
  }

  const first = startWriter(writeSource('contention-a', 'writer-a'), 'a');
  const second = startWriter(writeSource('contention-b', 'writer-b'), 'b');

  try {
    await waitFor(() => fs.existsSync(first.ready) && fs.existsSync(second.ready));
    fs.writeFileSync(go, 'go');

    const codes = await Promise.all([first.exited, second.exited]);
    assert.deepEqual(codes, [0, 0], `${first.stderr()}${second.stderr()}`);

    const doc = JSON.parse(fs.readFileSync(path.join(dir, 'skills-library.json'), 'utf8'));
    assert.deepEqual(doc.skills.map((item) => item.name).sort(), ['writer-a', 'writer-b']);
    for (const item of doc.skills) assert.equal(item.revisions.length, 1);
    assert.equal(fs.existsSync(path.join(dir, 'skills-library.json.lock')), false);
  } finally {
    for (const writer of [first, second]) {
      if (writer.child.exitCode === null) writer.child.kill('SIGKILL');
    }
  }
});

'use strict';

// The skill evidence loop on real skills: two from the local skills-repo and
// one pinned https URL, bulk verified through the passkey-gated dashboard
// bridge. A changed file drops to unverified, the diff and checks are shown,
// and attaching it needs the explicit override. The same run proves compliance
// logging, the ledger/envelope wire shape and the ingest tolerance for unknown
// names.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-skill-integration-'));
const saved = {
  HOME: process.env.HOME,
  STATE_DIR: process.env.ROOSTR_STATE_DIR,
  TASKS: process.env.ROOSTR_TASKS_FILE,
  SKILLS_REPO: process.env.ROOSTR_SKILLS_REPO,
};
process.env.HOME = root;
process.env.ROOSTR_STATE_DIR = path.join(root, 'state');

const skillLibrary = require('../src/skill-library');
const ledger = require('../src/ledger');
const share = require('../src/share');
const runner = require('../src/runner');
const ingest = require('../web/lib/ingest');
const { createSkillsBridge } = require('../dashboard/src/skills-bridge');

// The checkout and a worktree sit at different depths, so walk up for the
// shared skills repo instead of hardcoding one relative path.
function findRepo() {
  if (process.env.ROOSTR_SKILLS_REPO) return process.env.ROOSTR_SKILLS_REPO;
  let dir = __dirname;
  for (;;) {
    const candidate = path.join(dir, 'skills-repo');
    if (fs.existsSync(path.join(candidate, 'human-please', 'SKILL.md'))) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.join(os.homedir(), '.config', 'opencode', 'skills');
}
const REPO = findRepo();
const URL = 'https://github.com/anthropics/skills.git#skills/brand-guidelines';
const FROM_REPO = ['human-please', 'code-review'];

function skillExists(name) {
  return fs.existsSync(path.join(REPO, name, 'SKILL.md'));
}

function copySkill(name) {
  const src = path.join(REPO, name);
  const dest = path.join(root, `copy-${name}`);
  fs.cpSync(src, dest, { recursive: true });
  return dest;
}

function tasksFile() {
  const file = path.join(root, 'tasks.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      tasks: [
        {
          id: 'task-one',
          title: 'One',
          kind: 'feature',
          brief: 'b',
          report: 'r',
          status: 'pending',
          skills: [],
        },
        {
          id: 'task-two',
          title: 'Two',
          kind: 'feature',
          brief: 'b',
          report: 'r',
          status: 'pending',
          skills: [],
        },
      ],
    }, null, 2)
  );
  process.env.ROOSTR_TASKS_FILE = file;
  return file;
}

function hasNetwork() {
  try {
    execFileSync('git', ['ls-remote', 'https://github.com/anthropics/skills.git', 'HEAD'], {
      stdio: 'ignore',
      timeout: 25000,
    });
    return true;
  } catch {
    return false;
  }
}

test.after(() => {
  for (const [key, envName] of [
    ['HOME', 'HOME'],
    ['STATE_DIR', 'ROOSTR_STATE_DIR'],
    ['TASKS', 'ROOSTR_TASKS_FILE'],
    ['SKILLS_REPO', 'ROOSTR_SKILLS_REPO'],
  ]) {
    const value = saved[key];
    if (value === undefined) delete process.env[envName];
    else process.env[envName] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

test('real local and pinned URL imports are checked, diffed, bulk verified and override attached', { timeout: 120000 }, async (t) => {
  if (!skillExists('human-please') || !skillExists('code-review')) {
    t.skip(`needs a local skills-repo with human-please and code-review (looked in ${REPO})`);
    return;
  }
  assert.ok(skillExists('human-please'), `skills-repo at ${REPO}`);
  assert.ok(skillExists('code-review'), `skills-repo at ${REPO}`);
  tasksFile();

  const dir = path.join(root, 'library');
  const lib = skillLibrary.createLibrary({ dir });
  const bridge = createSkillsBridge({ roostrStateDir: dir });
  const session = { sub: 'pio', label: 'Pio passkey' };

  const one = copySkill('human-please');
  const two = copySkill('code-review');
  const localA = await lib.importSkill(one, { actor: 'pio' });
  const localB = await lib.importSkill(two, { actor: 'pio' });

  const network = hasNetwork();
  let urlImport = null;
  if (network) {
    urlImport = await lib.importSkill(URL, { actor: 'pio' });
    assert.equal(urlImport.skill.name, 'brand-guidelines');
    assert.match(urlImport.revision.hash, /^[0-9a-f]{64}$/);
  }

  const pending = lib.queue();
  const names = [localA.skill.name, localB.skill.name, ...(urlImport ? [urlImport.skill.name] : [])];
  for (const name of names) {
    const item = pending.find((row) => row.name === name);
    assert.ok(item, `${name} is in the review queue`);
    assert.deepEqual(
      item.checks.map((c) => c.id).sort(),
      ['front-matter', 'name', 'size', 'source']
    );
    assert.ok(item.checks.every((c) => c.ok));
  }

  // The passkey gate: no step-up is a 403, a step-up bulk verifies all names.
  const hashes = Object.fromEntries([
    [localA.skill.name, localA.revision.hash],
    [localB.skill.name, localB.revision.hash],
    ...(urlImport ? [[urlImport.skill.name, urlImport.revision.hash]] : []),
  ]);
  const items = Object.keys(hashes).map((name) => ({ name, hash: hashes[name] }));
  const denied = await bridge.handle({
    method: 'POST',
    pathname: '/agents/api/skills/verify',
    body: { items },
    session,
    steppedUp: false,
  });
  assert.equal(denied.status, 403);
  const bulk = await bridge.handle({
    method: 'POST',
    pathname: '/agents/api/skills/verify',
    body: { items, note: 'read the diff' },
    session,
    steppedUp: true,
  });
  assert.equal(bulk.status, 200);
  assert.deepEqual(bulk.body.errors, []);
  assert.equal(bulk.body.verified.length, names.length);
  assert.equal(lib.queue().length, 0);

  // A changed file is a new unverified revision with a visible diff.
  fs.appendFileSync(path.join(one, 'SKILL.md'), '\nOne extra reviewed line.\n');
  const changed = await lib.importSkill(one, { actor: 'pio' });
  assert.equal(changed.revision.state, 'unverified');
  assert.equal(lib.activeRevision(changed.skill).hash, localA.revision.hash);
  const diff = lib.diff(changed.skill.name, changed.revision.hash);
  assert.match(diff, /^\+\+\+ b\//m);
  assert.match(diff, /^\+One extra reviewed line\.$/m);

  // Verified attaches freely; the newer unverified revision needs the override.
  assert.throws(() => lib.attach('human-please', 'task-one'), /unverified revision/);
  const attached = lib.attach('human-please', 'task-two', { allowUnverified: true });
  assert.deepEqual(attached.skills, ['human-please']);
});

test('compliance records the pointer and hash, stays false after two minutes and shows in the library', async () => {
  const dir = path.join(root, 'compliance');
  const lib = skillLibrary.createLibrary({ dir });
  const source = path.join(root, 'compliance-src', 'checked-skill');
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, 'SKILL.md'), '---\nname: checked-skill\ndescription: Compliance.\n---\n\nBody.\n');
  const imported = await lib.importSkill(source);
  lib.verify('checked-skill', imported.revision.hash, { actor: 'pio' });
  const pointer = path.join(imported.revision.path, 'SKILL.md');

  const registryFile = path.join(dir, 'registry.json');
  const logsDir = path.join(dir, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const startedAt = '2026-11-25T12:00:00.000Z';
  const worker = {
    id: 'run-unread',
    mode: 'headless',
    state: 'done',
    pid: 999999,
    startedAt,
    skills: [{ name: 'checked-skill', hash: imported.revision.hash, file: pointer }],
    skillsRead: { 'checked-skill': false },
  };
  fs.writeFileSync(registryFile, JSON.stringify({ workers: [worker] }));
  fs.writeFileSync(path.join(logsDir, 'run-unread.log'), 'prompt echoed, no skill read\n');

  const base = {
    registryFile,
    logsDir,
    skillLibrary: lib,
    processTable: async () => new Map(),
  };
  await runner.refreshHeadless({ ...base, now: () => new Date(startedAt) });
  const open = lib.list().find((s) => s.name === 'checked-skill');
  assert.equal(open.compliance.checks, 1);
  assert.equal(open.compliance.unread, 1);
  assert.match(open.compliance.lastUsedAt, /^2026-11-25T12:00:00/);

  await runner.refreshHeadless({ ...base, now: () => new Date(Date.parse(startedAt) + 3 * 60 * 1000) });
  const after = lib.list().find((s) => s.name === 'checked-skill');
  assert.equal(after.compliance.reads, 0);
  assert.equal(after.compliance.unread, 1);
  assert.equal(after.compliance.readRate, 0);
  const rows = fs
    .readFileSync(lib.complianceFile(), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].path, pointer);
  assert.equal(rows[0].hash, imported.revision.hash);
  assert.equal(rows[1].final, true);
  const registry = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
  assert.equal(registry.workers[0].skillsRead['checked-skill'], false);

  // A log that names the pointer flips the same record to read.
  const readWorker = {
    ...worker,
    id: 'run-read',
    startedAt: '2026-11-25T13:00:00.000Z',
    skillsRead: { 'checked-skill': false },
  };
  fs.writeFileSync(registryFile, JSON.stringify({ workers: [readWorker] }));
  fs.writeFileSync(path.join(logsDir, 'run-read.log'), `Skills: read ${pointer} for checked-skill\n`);
  await runner.refreshHeadless({ ...base, now: () => new Date('2026-11-25T13:00:10.000Z') });
  const read = lib.list().find((s) => s.name === 'checked-skill');
  assert.equal(read.compliance.reads, 1);
  assert.equal(read.compliance.readRate, 0.5);
});

test('the ledger and share envelope carry name and hash, and ingest ignores unknown names', async () => {
  const file = path.join(root, 'ledger.jsonl');
  const hash = 'a'.repeat(64);
  const spawned = ledger.spawn(
    { pane: 'p1', task: 'proof', skills: [{ name: 'never-seen', hash, bytes: 100 }] },
    file
  );
  assert.deepEqual(spawned.entry.skills, [{ name: 'never-seen', hash, bytes: 100 }]);
  const spawnedAt = Date.parse(spawned.entry.at);
  const outcome = {
    at: new Date(spawnedAt + 1000).toISOString(),
    event: 'outcome',
    runId: spawned.entry.runId,
    outcome: 'pass',
    rework: 0,
    cost: 0.01,
    durationMs: 1000,
  };
  const envl = share.envelopeFor(spawned.entry, outcome, { host: 'test' });
  assert.deepEqual(envl.skills, [{ name: 'never-seen', hash, read: false }]);

  const checked = ingest.validateEnvelope(
    {
      schema: 1,
      id: '11111111-2222-4333-8444-555555555555',
      at: outcome.at,
      tool: 'opencode',
      model: 'm',
      effort: 'low',
      outcome: 'pass',
      rework: 0,
      skills: [
        { name: 'unique-unknown-name', hash, read: true },
        { name: 'Bad Name', hash },
        { name: 'other', hash: 'nope' },
      ],
    },
    spawnedAt
  );
  assert.equal(checked.ok, true);
  assert.deepEqual(checked.row.skills, [{ name: 'unique-unknown-name', hash, read: true }]);
});

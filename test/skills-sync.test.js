'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const skillLibrary = require('../src/skill-library');
const skillsIndex = require('../src/skills-index');
const syncShipped = require('../scripts/sync-shipped-skills');

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-sync-'));
}

const ENV_KEYS = ['ROOSTR_SKILLS_DIR', 'ROOSTR_SKILLS_LIBRARY', 'ROOSTR_SKILLS_INDEX', 'ROOSTR_SKILLS_ROOTS'];

function saveEnv() {
  return Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
}

// Point the default library and index at a throwaway state dir so the real
// ~/.roostr is never read or written.
function isolate(stateDir) {
  process.env.ROOSTR_SKILLS_DIR = path.join(stateDir, 'skills');
  process.env.ROOSTR_SKILLS_LIBRARY = path.join(stateDir, 'skills-library.json');
  process.env.ROOSTR_SKILLS_INDEX = path.join(stateDir, 'skills-index.json');
  delete process.env.ROOSTR_SKILLS_ROOTS;
}

function restoreEnv(saved) {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
}

function skill(root, name, body = 'body') {
  fs.mkdirSync(path.join(root, name), { recursive: true });
  fs.writeFileSync(path.join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: d\n---\n${body}\n`);
}

function sink() {
  let text = '';
  return { write: (s) => { text += s; }, text: () => text };
}

test('skills sync imports each skill, skips broken links and folders without SKILL.md, reports failures', async () => {
  const root = tmp();
  skill(root, 'alpha');
  skill(root, 'beta');
  fs.mkdirSync(path.join(root, 'docs'));
  fs.symlinkSync(path.join(root, 'nowhere'), path.join(root, 'ghost'));
  const calls = [];
  const lib = {
    trust: (p) => calls.push(['trust', path.basename(p)]),
    importSkill: async (p, o) => {
      const name = path.basename(p);
      if (name === 'beta') throw new Error('SKILL.md is too big');
      calls.push(['import', name, o.replace]);
      return { existing: false, skill: { name, state: 'verified' }, revision: { hash: 'abcdef0123456789', state: 'verified' } };
    },
  };
  const stdout = sink();
  const stderr = sink();
  const code = await skillLibrary.main(['sync', root, '--trust', '--replace', '--json'], { stdout, stderr, library: lib });
  assert.equal(code, 1, 'a failed skill makes the exit code 1');
  const doc = JSON.parse(stdout.text());
  assert.deepEqual(doc.imported.map((r) => r.name), ['alpha']);
  assert.deepEqual(doc.failed.map((r) => r.name), ['beta']);
  assert.deepEqual(doc.skipped.map((r) => `${r.name}:${r.reason}`).sort(), ['docs:no SKILL.md', 'ghost:broken link']);
  assert.deepEqual(calls.filter((c) => c[0] === 'trust').map((c) => c[1]), ['alpha', 'beta']);
  assert.deepEqual(calls.find((c) => c[0] === 'import'), ['import', 'alpha', true]);
  fs.rmSync(root, { recursive: true, force: true });
});

test('skills sync without a directory is a usage error', async () => {
  const stderr = sink();
  const code = await skillLibrary.main(['sync'], { stdout: sink(), stderr, library: {} });
  assert.equal(code, 2);
});

test('sync-shipped-skills copies the repo text, drops the full-text pointer, and --check changes nothing', () => {
  const repo = tmp();
  const shipped = tmp();
  skill(repo, 'one', 'new text\n\nThe full original text is in `references/full-skill.md`; read it only when needed.');
  skill(shipped, 'one', 'old text');
  skill(shipped, 'local-only', 'x');
  const out = sink();
  assert.equal(syncShipped.run(repo, { check: true, shipped, out }), 1);
  assert.match(fs.readFileSync(path.join(shipped, 'one', 'SKILL.md'), 'utf8'), /old text/);
  assert.match(out.text(), /differs one/);
  assert.match(out.text(), /not in the skills repo: local-only/);
  const out2 = sink();
  syncShipped.run(repo, { shipped, out: out2 });
  const text = fs.readFileSync(path.join(shipped, 'one', 'SKILL.md'), 'utf8');
  assert.match(text, /new text/);
  assert.doesNotMatch(text, /full-skill\.md/);
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(shipped, { recursive: true, force: true });
});

test('sync-shipped-skills keeps shipped reference files current and ships no new ones', () => {
  const repo = tmp();
  const shipped = tmp();
  skill(repo, 'one', 'same');
  skill(shipped, 'one', 'same');
  for (const [root, file, body] of [
    [repo, 'kept.md', 'new reference\n'], [repo, 'full-skill.md', 'not shipped\n'],
    [shipped, 'kept.md', 'old reference\n'], [shipped, 'gone.md', 'orphan\n'],
  ]) {
    fs.mkdirSync(path.join(root, 'one', 'references'), { recursive: true });
    fs.writeFileSync(path.join(root, 'one', 'references', file), body);
  }
  const out = sink();
  assert.equal(syncShipped.run(repo, { check: true, shipped, out }), 1);
  assert.match(out.text(), /differs one\/references\/kept\.md/);
  assert.match(out.text(), /not in the skills repo: one\/references\/gone\.md/);
  syncShipped.run(repo, { shipped, out: sink() });
  assert.equal(fs.readFileSync(path.join(shipped, 'one', 'references', 'kept.md'), 'utf8'), 'new reference\n');
  assert.equal(fs.existsSync(path.join(shipped, 'one', 'references', 'full-skill.md')), false);
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(shipped, { recursive: true, force: true });
});

test('front matter: a folded or literal description is read whole, not as ">-"', () => {
  const idx = require('../src/skills-index');
  const folded = idx.parseFrontMatter('---\nname: deploy-x\ndescription: >-\n  Use when a service is\n  deployed on the box.\ntags: [ops]\n---\nbody\n');
  assert.equal(folded.description, 'Use when a service is deployed on the box.');
  assert.deepEqual(folded.tags, ['ops']);
  const literal = idx.parseFrontMatter('---\nname: y\ndescription: |\n  line one\n  line two\nother: z\n---\n');
  assert.equal(literal.description, 'line one line two');
  const plain = idx.parseFrontMatter('---\nname: z\ndescription: "plain one"\n---\n');
  assert.equal(plain.description, 'plain one');
});

test('recommend: inflections share a stem, so "deploy" finds a skill about deployed services', () => {
  const rec = require('../src/skills-recommend');
  const index = { skills: [{ name: 'ship', description: 'Use when a service is deployed or restarted', tags: [], bytes: 1000, hash: 'h', maxBytes: 8192 }] };
  const picks = rec.recommend('deploy and restart the service', 'feature', { index, evidenceRows: [], complianceEntries: [], config: { skills: { maxPerTask: 3 } } });
  assert.deepEqual(picks.map((p) => p.name), ['ship']);
});

test('skills sync --from-repo imports with trust, reindexes, syncs shipped copies and records the reviewer', async () => {
  const repo = tmp();
  const shipped = tmp();
  const state = tmp();
  const saved = saveEnv();
  isolate(state);
  try {
    skill(repo, 'sync-flow', 'alpha\n');
    skill(shipped, 'sync-flow', 'stale\n');
    const stdout = sink();
    const stderr = sink();
    const code = await skillLibrary.main(
      ['sync', '--from-repo', repo, '--actor', 'reviewer', '--json'],
      { stdout, stderr, shippedDir: shipped }
    );
    assert.equal(code, 0, stderr.text());
    const doc = JSON.parse(stdout.text());
    assert.equal(doc.mode, 'from-repo');
    assert.equal(doc.actor, 'reviewer');
    assert.deepEqual(doc.shipped.synced, ['sync-flow']);
    assert.equal(doc.shipped.inSync, true);
    assert.ok(doc.index.skills >= 1);
    const imported = doc.imported.find((r) => r.name === 'sync-flow');
    assert.ok(imported, 'sync-flow was imported');
    assert.equal(typeof imported.added, 'number');

    const listed = skillLibrary.defaultLibrary.list().find((s) => s.name === 'sync-flow');
    assert.equal(listed.latest.state, 'verified');
    assert.equal(listed.latest.reviewedBy, 'reviewer');
    assert.equal(listed.latest.reviewNote, 'trusted sync');

    assert.match(fs.readFileSync(path.join(shipped, 'sync-flow', 'SKILL.md'), 'utf8'), /alpha/);
    const index = skillsIndex.loadIndex();
    assert.equal(index.skills.find((s) => s.name === 'sync-flow').hash, listed.latest.hash);
  } finally {
    restoreEnv(saved);
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(shipped, { recursive: true, force: true });
    fs.rmSync(state, { recursive: true, force: true });
  }
});

test('one sync after an edit prints the per-skill diff stat and leaves index and shipped copy in sync', async () => {
  const repo = tmp();
  const shipped = tmp();
  const state = tmp();
  const saved = saveEnv();
  isolate(state);
  try {
    skill(repo, 'sync-edit', 'alpha\n');
    skill(shipped, 'sync-edit', 'alpha\n');
    const bootstrap = await skillLibrary.main(
      ['sync', '--from-repo', repo, '--actor', 'boot'],
      { stdout: sink(), stderr: sink(), shippedDir: shipped }
    );
    assert.equal(bootstrap, 0);

    skill(repo, 'sync-edit', 'delta\n');
    const stdout = sink();
    const stderr = sink();
    const code = await skillLibrary.main(
      ['sync', '--from-repo', repo, '--actor', 'reviewer'],
      { stdout, stderr, shippedDir: shipped }
    );
    assert.equal(code, 0, stderr.text());
    const text = stdout.text();
    assert.match(text, /\+ sync-edit [0-9a-f]{10} \+\d+ -\d+/);
    assert.match(text, /shipped: synced sync-edit/);
    assert.match(text, /indexed \d+ skill\(s\)/);

    const listed = skillLibrary.defaultLibrary.list().find((s) => s.name === 'sync-edit');
    assert.equal(listed.latest.reviewedBy, 'reviewer');
    const want = fs.readFileSync(path.join(repo, 'sync-edit', 'SKILL.md'), 'utf8').replace(/\n+$/, '\n');
    assert.equal(fs.readFileSync(path.join(shipped, 'sync-edit', 'SKILL.md'), 'utf8'), want);
    const index = skillsIndex.loadIndex();
    assert.equal(index.skills.find((s) => s.name === 'sync-edit').hash, listed.latest.hash);
    assert.deepEqual(syncShipped.inspect(repo, { shipped }), { differing: [], missing: [] });
  } finally {
    restoreEnv(saved);
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(shipped, { recursive: true, force: true });
    fs.rmSync(state, { recursive: true, force: true });
  }
});


test('the sample hook syncs from the main checkout only, never a worktree or a side branch', () => {
  const { execFileSync } = require('node:child_process');
  const root = tmp();
  const repo = path.join(root, 'repo');
  const marker = path.join(root, 'calls');
  const fake = path.join(root, 'roostr');
  fs.writeFileSync(fake, `#!/bin/sh\necho "$4" >> '${marker}'\n`, { mode: 0o755 });
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('GIT_')) env[k] = v;
  env.ROOSTR_BIN = fake;
  const git = (cwd, ...args) => execFileSync('git', [
    '-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args,
  ], { cwd, env, stdio: 'ignore' });
  const calls = () => (fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').trim().split('\n').length : 0);

  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  const sample = path.join(__dirname, '..', 'scripts', 'skills-post-commit.sample');
  for (const name of ['post-commit', 'post-merge']) {
    const hook = path.join(repo, '.git', 'hooks', name);
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    fs.copyFileSync(sample, hook);
    fs.chmodSync(hook, 0o755);
  }
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'one');
  assert.equal(calls(), 1);

  const wt = path.join(root, 'wt');
  git(repo, 'worktree', 'add', '-q', '-b', 'crew/x', wt);
  git(wt, 'commit', '-q', '--allow-empty', '-m', 'unreviewed');
  assert.equal(calls(), 1);

  git(repo, 'checkout', '-q', '-b', 'side');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'side');
  assert.equal(calls(), 1);

  git(repo, 'checkout', '-q', 'main');
  git(repo, 'merge', '-q', '--ff-only', 'crew/x');
  assert.equal(calls(), 2);
});

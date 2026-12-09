'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-skills-'));
const statePath = path.join(root, 'state');
const skillRoot = path.join(root, 'skills');
const skillsIndex = require('../src/skills-index');
const skillsRecommend = require('../src/skills-recommend');
const tasks = require('../src/tasks');
const runner = require('../src/runner');
const config = require('../src/config');

const indexFile = path.join(statePath, 'skills-index.json');
const saved = {
  HOME: process.env.HOME,
  stateDir: process.env.ROOSTR_STATE_DIR,
  index: process.env.ROOSTR_SKILLS_INDEX,
  roots: process.env.ROOSTR_SKILLS_ROOTS,
  skills: process.env.ROOSTR_SKILLS,
};
process.env.HOME = root;
process.env.ROOSTR_STATE_DIR = statePath;
process.env.ROOSTR_SKILLS_INDEX = indexFile;
process.env.ROOSTR_SKILLS_ROOTS = skillRoot;

function writeSkill(name, { description = 'A test skill for routing.', tags = '', body = 'Body.\n' } = {}) {
  const dir = path.join(skillRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n${tags ? `tags: ${tags}\n` : ''}---\n\n${body}`);
  return dir;
}

writeSkill('docs-writer', { description: 'Write docs and review prose.', tags: 'docs, review' });
writeSkill('worker-dispatch', { description: 'Dispatch workers and supervise panes.', tags: 'workers, dispatch' });
writeSkill('no-front', { description: '' });
fs.writeFileSync(path.join(skillRoot, 'no-front', 'SKILL.md'), 'no front matter here\n');

function buf(label) {
  let text = '';
  return {
    stdout: { write: (s) => { text += s; } },
    stderr: { write: (s) => { text += s; } },
    get text() { return text; },
    label,
  };
}

function fakeConfig(overrides = {}) {
  return {
    ...config.defaultConfig(),
    skills: { ...config.defaultConfig().skills, roots: [skillRoot], ...overrides },
  };
}

function taskFile(doc) {
  const file = path.join(root, `tasks-${Math.random().toString(36).slice(2)}.json`);
  const raw = { ...doc, approval: { approved: true, hash: tasks.planHash(doc) } };
  fs.writeFileSync(file, JSON.stringify(raw, null, 2));
  return file;
}

function task(overrides = {}) {
  return {
    id: 'package-a',
    title: 'Write docs',
    kind: 'docs',
    brief: 'docs/tasks/a.md',
    report: 'docs/reports/a.md',
    owns: ['src/a.js'],
    status: 'pending',
    ...overrides,
  };
}

async function dispatchWith(doc, cfg, extra = {}) {
  const file = taskFile(doc);
  const spawned = [];
  const results = [];
  const out = buf('out');
  const code = await tasks.dispatch(['--file', file], {
    root: path.join(root, 'worktrees'),
    cwd: root,
    config: cfg,
    stdout: out.stdout,
    stderr: out.stderr,
    ledgerFile: path.join(root, `ledger-${Math.random().toString(36).slice(2)}.jsonl`),
    execFile: async () => ({ code: 0, stdout: '', stderr: '' }),
    spawnHeadless: async (opts) => {
      spawned.push(opts);
      return { id: opts.id, pid: 123, logFile: path.join(root, 'x.log') };
    },
    spawnDeps: { samplePidRssKb: async () => 1 },
    ...extra,
  });
  return { code, spawned, results, out };
}

test.after(() => {
  for (const [key, value] of Object.entries(saved)) {
    const name = key === 'stateDir' ? 'ROOSTR_STATE_DIR' : key === 'index' ? 'ROOSTR_SKILLS_INDEX' : key === 'roots' ? 'ROOSTR_SKILLS_ROOTS' : key === 'skills' ? 'ROOSTR_SKILLS' : 'HOME';
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(root, { recursive: true, force: true });
});

test('index parses front matter and ignores a file without it', () => {
  const index = skillsIndex.buildIndex({ roots: [skillRoot], warn: () => {} });
  assert.deepEqual(index.skills.map((s) => s.name).sort(), ['docs-writer', 'worker-dispatch']);
  const writer = index.skills.find((s) => s.name === 'docs-writer');
  assert.deepEqual(writer.tags, ['docs', 'review']);
  assert.ok(writer.bytes > 0);
});

test('index skips a corrupt root with a warning', () => {
  const warnings = [];
  const index = skillsIndex.buildIndex({ roots: [path.join(root, 'missing'), skillRoot], warn: (m) => warnings.push(m) });
  assert.equal(index.skills.length, 2);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /skills root skipped/);
});

test('index write and load round-trip through the state index', () => {
  const built = skillsIndex.buildIndex({ roots: [skillRoot], warn: () => {} });
  skillsIndex.writeIndex(built, indexFile);
  const loaded = skillsIndex.loadIndex(indexFile);
  assert.equal(loaded.skills.length, 2);
  assert.ok(fs.existsSync(indexFile));
});

test('tag hits order above description hits and the cap holds', () => {
  const index = {
    skills: [
      { name: 'described', description: 'docs guide prose', tags: [], bytes: 100, dir: '' },
      { name: 'tagged', description: 'nothing useful', tags: ['docs'], bytes: 100, dir: '' },
    ],
  };
  const picks = skillsRecommend.recommend('write docs guide prose', 'docs', { index, maxPerTask: 3 });
  assert.deepEqual(picks.map((p) => p.name), ['tagged', 'described']);
  assert.match(picks[0].reason, /tag:docs/);
});

test('a skill over 8 KB is penalised against a smaller equal match', () => {
  const index = {
    skills: [
      { name: 'huge', description: 'docs', tags: ['docs'], bytes: 12 * 1024, dir: '' },
      { name: 'small', description: 'docs', tags: ['docs'], bytes: 500, dir: '' },
    ],
  };
  const picks = skillsRecommend.recommend('docs', 'docs', { index, maxPerTask: 3 });
  assert.deepEqual(picks.map((p) => p.name), ['small', 'huge']);
});

test('a skill inside its imported maxBytes budget is not penalised', () => {
  const index = {
    skills: [
      { name: 'big-budget', description: 'docs', tags: ['docs'], bytes: 12 * 1024, maxBytes: 16 * 1024, dir: '' },
      { name: 'small', description: 'docs', tags: ['docs'], bytes: 500, dir: '' },
    ],
  };
  const picks = skillsRecommend.recommend('docs', 'docs', { index, maxPerTask: 3 });
  assert.deepEqual(picks.map((p) => p.name), ['small', 'big-budget']);
  assert.equal(picks[0].score, picks[1].score);
});

test('recommend returns at most maxPerTask', () => {
  const index = { skills: [] };
  for (const name of ['a-one', 'b-two', 'c-three', 'd-four']) {
    index.skills.push({ name, description: 'docs', tags: ['docs'], bytes: 100, dir: '' });
  }
  assert.equal(skillsRecommend.recommend('docs', 'docs', { index, maxPerTask: 2 }).length, 2);
});

test('an unknown task skill is rejected by validate', () => {
  const built = skillsIndex.buildIndex({ roots: [skillRoot], warn: () => {} });
  const out = tasks.validate({ version: 1, tasks: [task({ skills: ['ghost'] })] }, { index: built });
  assert.ok(out.errors.some((e) => /unknown skill "ghost"/.test(e)));
});

test('validate keeps up to three known skills and rejects a fourth', () => {
  writeSkill('extra-one', { tags: 'tooling' });
  writeSkill('extra-two', { tags: 'tooling' });
  const built = skillsIndex.buildIndex({ roots: [skillRoot], warn: () => {} });
  const ok = tasks.validate({ version: 1, tasks: [task({ skills: ['docs-writer', 'worker-dispatch', 'extra-one'] })] }, { index: built });
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.tasks[0].skills, ['docs-writer', 'worker-dispatch', 'extra-one']);
  const tooMany = tasks.validate({ version: 1, tasks: [task({ skills: ['docs-writer', 'worker-dispatch', 'extra-one', 'extra-two'] })] }, { index: built });
  assert.ok(tooMany.errors.some((e) => /at most 3/.test(e)));
});

test('dispatch appends one skills pointer line per attached skill', async () => {
  const built = skillsIndex.buildIndex({ roots: [skillRoot], warn: () => {} });
  skillsIndex.writeIndex(built, indexFile);
  const { code, spawned } = await dispatchWith({ version: 1, tasks: [task({ skills: ['docs-writer'] })] }, fakeConfig(), { skillsIndex: skillsIndex.loadIndex() });
  assert.equal(code, 0);
  assert.equal(spawned.length, 1);
  assert.match(spawned[0].task, /^Skills: read .*docs-writer\/SKILL\.md for docs-writer$/m);
  assert.equal(spawned[0].skills[0].name, 'docs-writer');
});

test('auto off attaches nothing when the task names no skills', async () => {
  const built = skillsIndex.buildIndex({ roots: [skillRoot], warn: () => {} });
  const { spawned } = await dispatchWith({ version: 1, tasks: [task()] }, fakeConfig({ auto: false }), { skillsIndex: built });
  assert.ok(!/^Skills:/m.test(spawned[0].task));
  assert.deepEqual(spawned[0].skills, []);
});

test('auto on recommends and records skills on the ledger spawn', async () => {
  const built = skillsIndex.buildIndex({ roots: [skillRoot], warn: () => {} });
  const cfg = fakeConfig({ auto: true });
  const file = taskFile({ version: 1, tasks: [task()] });
  const ledgerFile = path.join(root, 'auto-ledger.jsonl');
  const spawned = [];
  await tasks.dispatch(['--file', file], {
    root: path.join(root, 'worktrees'),
    cwd: root,
    config: cfg,
    ledgerFile,
    skillsIndex: built,
    stdout: { write: () => {} },
    stderr: { write: () => {} },
    execFile: async () => ({ code: 0, stdout: '', stderr: '' }),
    spawnHeadless: async (opts) => { spawned.push(opts); return { id: opts.id, pid: 1, logFile: '' }; },
  });
  assert.match(spawned[0].task, /^Skills: read .*skills\/docs-writer\/SKILL\.md for docs-writer$/m);
  const entries = fs.readFileSync(ledgerFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const spawn = entries.find((e) => e.event === 'spawn');
  assert.equal(spawn.skills[0].name, 'docs-writer');
  assert.ok(spawn.skills[0].bytes > 0);
});

test('ROOSTR_SKILLS=off disables attachment even with auto on', async () => {
  const built = skillsIndex.buildIndex({ roots: [skillRoot], warn: () => {} });
  const previous = process.env.ROOSTR_SKILLS;
  process.env.ROOSTR_SKILLS = 'off';
  try {
    const { spawned } = await dispatchWith({ version: 1, tasks: [task()] }, fakeConfig({ auto: true }), { skillsIndex: built });
    assert.ok(!/^Skills:/m.test(spawned[0].task));
  } finally {
    if (previous === undefined) delete process.env.ROOSTR_SKILLS;
    else process.env.ROOSTR_SKILLS = previous;
  }
});

test('a symlinked duplicate keeps the canonical name directory', () => {
  const repoSkills = path.join(__dirname, '..', 'skills');
  if (!fs.existsSync(path.join(repoSkills, 'roostr', 'SKILL.md'))) return;
  const index = skillsIndex.buildIndex({ roots: [repoSkills], warn: () => {} });
  const roostr = index.skills.find((s) => s.name === 'roostr');
  assert.ok(roostr);
  assert.equal(path.basename(roostr.dir), 'roostr');
  assert.match(skillsIndex.skillFile(roostr), /roostr\/SKILL\.md$/);
});

test('compliance detects a SKILL.md path in the log and keeps a prior read', () => {
  const log = 'Skills: read /repo/skills/docs-writer/SKILL.md for docs-writer\n';
  const out = runner.detectSkillsRead(log, [{ name: 'docs-writer' }, { name: 'worker-dispatch' }], { 'worker-dispatch': true });
  assert.deepEqual(out, { 'docs-writer': true, 'worker-dispatch': true });
  const viaFile = runner.detectSkillsRead('opened /repo/skills/crew-board/SKILL.md', [{ name: 'roostr', file: '/repo/skills/crew-board/SKILL.md' }]);
  assert.equal(viaFile.roostr, true);
  assert.equal(runner.skillsWindowOpen(new Date(Date.now() - 60 * 1000).toISOString()), true);
  assert.equal(runner.skillsWindowOpen(new Date(Date.now() - 3 * 60 * 1000).toISOString()), false);
});

test('config normalises skills and ROOSTR_SKILLS=off wins over stored config', () => {
  const { config: c, warnings } = config.normalize({ skills: { roots: [skillRoot], maxPerTask: 9, enabled: true, auto: true } });
  assert.deepEqual(c.skills.roots, [skillRoot]);
  assert.equal(c.skills.maxPerTask, 3);
  assert.equal(c.skills.auto, true);
  assert.ok(warnings.some((w) => /maxPerTask/.test(w)));

  const previous = process.env.ROOSTR_SKILLS;
  process.env.ROOSTR_SKILLS = 'off';
  try {
    const off = config.loadConfig().config;
    assert.equal(off.skills.enabled, false);
  } finally {
    if (previous === undefined) delete process.env.ROOSTR_SKILLS;
    else process.env.ROOSTR_SKILLS = previous;
  }
});

test('skills index and list commands print counts and rows', () => {
  const out = buf('cli');
  assert.equal(skillsIndex.main(['index'], { stdout: out.stdout, stderr: out.stderr }), 0);
  assert.match(out.text, /indexed 4 skill\(s\)/);
  const listed = buf('list');
  assert.equal(skillsIndex.main(['list', '--json'], { stdout: listed.stdout, stderr: listed.stderr }), 0);
  assert.equal(JSON.parse(listed.text).skills.length, 4);
  const recommended = buf('recommend');
  assert.equal(skillsIndex.main(['recommend', '--task', 'write docs', '--kind', 'docs', '--json'], { stdout: recommended.stdout, stderr: recommended.stderr }), 0);
  assert.equal(JSON.parse(recommended.text).skills[0].name, 'docs-writer');
});

test('parseFrontMatter supports inline, bracketed, and multiline YAML lists for tags, projects and paths', () => {
  const inline = skillsIndex.parseFrontMatter('---\nname: a\ndescription: desc\ntags: foo, bar\nprojects: roostr, docs\npaths: src/, test/\n---\n');
  assert.deepEqual(inline.tags, ['foo', 'bar']);
  assert.deepEqual(inline.projects, ['roostr', 'docs']);
  assert.deepEqual(inline.paths, ['src/', 'test/']);

  const bracketed = skillsIndex.parseFrontMatter('---\nname: b\ndescription: desc\ntags: [Alpha, Beta]\nprojects: [my-game]\npaths: [src/*.js]\n---\n');
  assert.deepEqual(bracketed.tags, ['alpha', 'beta']);
  assert.deepEqual(bracketed.projects, ['my-game']);
  assert.deepEqual(bracketed.paths, ['src/*.js']);

  const multiline = skillsIndex.parseFrontMatter('---\nname: c\ndescription: desc\ntags:\n  - One\n  - Two\nprojects:\n  - repo-a\n  - repo-b\npaths:\n  - docs/\n  - src/skills-*\n---\n');
  assert.deepEqual(multiline.tags, ['one', 'two']);
  assert.deepEqual(multiline.projects, ['repo-a', 'repo-b']);
  assert.deepEqual(multiline.paths, ['docs/', 'src/skills-*']);
});

test('lintSkills reports missing tags, oversized skills, and invalid front matter', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-lint-'));
  fs.mkdirSync(path.join(root, 'no-tags'));
  fs.writeFileSync(path.join(root, 'no-tags', 'SKILL.md'), '---\nname: no-tags\ndescription: ok\n---\n');
  fs.mkdirSync(path.join(root, 'big'));
  fs.writeFileSync(path.join(root, 'big', 'SKILL.md'), `---\nname: big\ndescription: ok\ntags: [a]\n---\n${'x'.repeat(70000)}`);
  fs.mkdirSync(path.join(root, 'broken'));
  fs.writeFileSync(path.join(root, 'broken', 'SKILL.md'), 'not front matter');

  const res = skillsIndex.lintSkills({ roots: [root] });
  assert.equal(res.ok, false);
  assert.equal(res.errors.length, 1);
  assert.equal(res.errors[0].code, 'invalid_front_matter');
  assert.ok(res.warnings.some((w) => w.skill === 'no-tags' && w.code === 'missing_tags'));
  assert.ok(res.warnings.some((w) => w.skill === 'big' && w.code === 'oversized'));
});

test('recommend respects maxPerTask 0, owns path matching, byte budget, and learned lift', () => {
  assert.equal(skillsRecommend.SKILLS_MAX, 5);
  assert.equal(skillsRecommend.DEFAULT_BYTE_BUDGET, Infinity);

  const index = {
    generatedAt: new Date().toISOString(),
    skills: [
      { name: 'router-skill', description: 'general helper', tags: ['routing'], paths: ['src/skills-*'], bytes: 4000, root: '/tmp' },
      { name: 'heavy-skill', description: 'routing helper', tags: ['routing'], paths: [], bytes: 14000, root: '/tmp' },
      { name: 'light-skill', description: 'routing helper', tags: ['routing'], paths: [], bytes: 2000, root: '/tmp' },
    ],
  };

  assert.deepEqual(skillsRecommend.recommend('routing', 'code', { index, maxPerTask: 0 }), []);

  const byOwns = skillsRecommend.recommend('general task', 'code', {
    index,
    owns: ['src/skills-index.js'],
    evidenceRows: [],
  });
  assert.equal(byOwns[0].name, 'router-skill');
  assert.match(byOwns[0].reason, /path:src\/skills-\*/);

  const budgeted = skillsRecommend.recommend('routing', 'code', {
    index,
    maxPerTask: 3,
    maxBytes: 7000,
    evidenceRows: [],
  });
  assert.ok(budgeted.every((s) => s.name !== 'heavy-skill'));
  assert.ok(budgeted.reduce((sum, s) => sum + s.bytes, 0) <= 7000);

  const evidenceRows = [
    { runId: 'r1', kind: 'code', outcome: 'pass', rework: 0, skills: ['light-skill'] },
    { runId: 'r2', kind: 'code', outcome: 'pass', rework: 0, skills: ['light-skill'] },
    { runId: 'r3', kind: 'code', outcome: 'pass', rework: 0, skills: ['light-skill'] },
    { runId: 'r4', kind: 'code', outcome: 'pass', rework: 0, skills: ['light-skill'] },
    { runId: 'r5', kind: 'code', outcome: 'pass', rework: 0, skills: ['light-skill'] },
    { runId: 'r6', kind: 'code', outcome: 'fail', rework: 1, skills: [] },
  ];
  const lifted = skillsRecommend.recommend('routing', 'code', {
    index,
    maxPerTask: 3,
    evidenceRows,
  });
  const light = lifted.find((s) => s.name === 'light-skill');
  assert.ok(light);
  assert.match(light.reason, /lift:\+100%\(n=5\)/);
});

test('recommend computes lift from real ledger.spawn skill objects', () => {
  const index = {
    generatedAt: new Date().toISOString(),
    skills: [
      { name: 'light-skill', description: 'routing helper', tags: ['routing'], paths: [], bytes: 2000, root: '/tmp' },
    ],
  };

  const spawnSkill = { name: 'light-skill', hash: 'abc123', bytes: 2000 };
  const evidenceRows = [
    { runId: 'r1', kind: 'code', outcome: 'pass', rework: 0, skills: [spawnSkill] },
    { runId: 'r2', kind: 'code', outcome: 'pass', rework: 0, skills: [spawnSkill] },
    { runId: 'r3', kind: 'code', outcome: 'pass', rework: 0, skills: [spawnSkill] },
    { runId: 'r4', kind: 'code', outcome: 'pass', rework: 0, skills: [spawnSkill] },
    { runId: 'r5', kind: 'code', outcome: 'pass', rework: 0, skills: [spawnSkill] },
    { runId: 'r6', kind: 'code', outcome: 'fail', rework: 1, skills: [] },
  ];

  const lifted = skillsRecommend.recommend('routing', 'code', {
    index,
    maxPerTask: 3,
    evidenceRows,
  });
  const light = lifted.find((s) => s.name === 'light-skill');
  assert.ok(light);
  assert.match(light.reason, /lift:\+100%\(n=5\)/);
});

test('recommend computes lift from rows the ledger itself wrote', (t) => {
  const ledger = require('../src/ledger');
  const evidence = require('../src/evidence');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-lift-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'ledger.jsonl');
  const run = (runId, skills, result) => {
    ledger.recordSpawn({ runId, paneId: runId, task: runId, kind: 'code', tool: 'agy', model: 'm', effort: 'low', skills }, file);
    ledger.append({ at: new Date().toISOString(), event: 'outcome', stage: 'verify', runId, outcome: result, rework: 0 }, file);
  };
  for (let i = 1; i <= 5; i += 1) run(`with-${i}`, [{ name: 'light-skill', hash: 'abc123', bytes: 2000 }], 'pass');
  run('without-1', [], 'fail');

  const index = {
    generatedAt: new Date().toISOString(),
    skills: [{ name: 'light-skill', description: 'routing helper', tags: ['routing'], paths: [], bytes: 2000, root: dir }],
  };
  const [light] = skillsRecommend.recommend('routing', 'code', {
    index,
    maxPerTask: 3,
    evidenceRows: evidence.loadRows({ ledgerPath: file }),
    complianceEntries: [],
  });
  assert.match(light.reason, /lift:\+100%\(n=5\)/);
});

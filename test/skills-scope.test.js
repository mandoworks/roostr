'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const skillsIndex = require('../src/skills-index');
const skillsRecommend = require('../src/skills-recommend');
const tasks = require('../src/tasks');
const config = require('../src/config');

function makeSkill(root, name, { description = 'Skill description.', tags = [], projects = [], paths = [] } = {}) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  const lines = ['---', `name: ${name}`, `description: ${description}`];
  if (tags.length) lines.push(`tags: [${tags.join(', ')}]`);
  if (projects.length) lines.push(`projects: [${projects.join(', ')}]`);
  if (paths.length) lines.push(`paths: [${paths.join(', ')}]`);
  lines.push('---', '', 'Body.');
  fs.writeFileSync(path.join(dir, 'SKILL.md'), lines.join('\n') + '\n');
  return dir;
}

test('parseFrontMatter and index round-trip preserve projects and paths', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-scope-idx-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const parsed = skillsIndex.parseFrontMatter([
    '---',
    'name: game-combat',
    'description: Combat tuning for the game.',
    'tags: [combat, balance]',
    'projects:',
    '  - my-game',
    '  - arena-sim',
    'paths: [src/combat/, data/weapons.json]',
    '---',
  ].join('\n'));
  assert.deepEqual(parsed.projects, ['my-game', 'arena-sim']);
  assert.deepEqual(parsed.paths, ['src/combat/', 'data/weapons.json']);

  const skillsDir = path.join(root, 'skills');
  makeSkill(skillsDir, 'game-combat', {
    description: 'Combat tuning and damage balance.',
    tags: ['combat', 'balance'],
    projects: ['my-game'],
    paths: ['src/combat/'],
  });
  makeSkill(skillsDir, 'global-docs', {
    description: 'Write clear technical documentation.',
    tags: ['docs'],
  });

  const built = skillsIndex.buildIndex({ roots: [skillsDir], warn: () => {} });
  const indexFile = path.join(root, 'skills-index.json');
  skillsIndex.writeIndex(built, indexFile);
  const loaded = skillsIndex.loadIndex(indexFile);

  const game = loaded.skills.find((s) => s.name === 'game-combat');
  const global = loaded.skills.find((s) => s.name === 'global-docs');
  assert.deepEqual(game.projects, ['my-game']);
  assert.deepEqual(game.paths, ['src/combat/']);
  assert.deepEqual(global.projects, []);
  assert.deepEqual(global.paths, []);
});

test('a game-scoped skill is not recommended for another repo, while unscoped skills stay global', () => {
  const index = {
    skills: [
      {
        name: 'game-combat',
        description: 'Balance combat stats and weapon damage.',
        tags: ['combat', 'balance', 'feature'],
        projects: ['my-game'],
        paths: [],
        bytes: 400,
        dir: '/tmp/skills/game-combat',
      },
      {
        name: 'clean-code',
        description: 'Refactor combat modules cleanly.',
        tags: ['combat', 'refactor'],
        projects: [],
        paths: [],
        bytes: 400,
        dir: '/tmp/skills/clean-code',
      },
    ],
  };

  const otherRepo = skillsRecommend.recommend('balance combat feature', 'feature', {
    index,
    project: 'roostr',
    evidenceRows: [],
    complianceEntries: [],
  });
  assert.deepEqual(otherRepo.map((s) => s.name), ['clean-code']);

  const sameRepo = skillsRecommend.recommend('balance combat feature', 'feature', {
    index,
    project: 'my-game',
    evidenceRows: [],
    complianceEntries: [],
  });
  assert.deepEqual(sameRepo.map((s) => s.name), ['game-combat', 'clean-code']);
});

test('path-scoped skills match only when an owns path matches (or project matches)', () => {
  const index = {
    skills: [
      {
        name: 'ui-craft',
        description: 'Dashboard table layout and contrast checks.',
        tags: ['ui', 'css'],
        projects: [],
        paths: ['dashboard/src/'],
        bytes: 400,
        dir: '/tmp/skills/ui-craft',
      },
      {
        name: 'game-physics',
        description: 'Physics step and collision checks.',
        tags: ['physics'],
        projects: ['my-game'],
        paths: ['src/physics/'],
        bytes: 400,
        dir: '/tmp/skills/game-physics',
      },
    ],
  };

  const noOwns = skillsRecommend.recommend('dashboard ui css layout', 'feature', {
    index,
    project: 'roostr',
    owns: ['src/tasks.js'],
    evidenceRows: [],
    complianceEntries: [],
  });
  assert.deepEqual(noOwns, []);

  const withOwns = skillsRecommend.recommend('dashboard ui css layout', 'feature', {
    index,
    project: 'roostr',
    owns: ['dashboard/src/App.jsx'],
    evidenceRows: [],
    complianceEntries: [],
  });
  assert.deepEqual(withOwns.map((s) => s.name), ['ui-craft']);

  const byPathOrProject = skillsRecommend.recommend('physics collision', 'feature', {
    index,
    project: 'roostr',
    owns: ['src/physics/world.js'],
    evidenceRows: [],
    complianceEntries: [],
  });
  assert.deepEqual(byPathOrProject.map((s) => s.name), ['game-physics']);
});

test('"fix the flaky test" attaches no unrelated skill due to minimum score of 3', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-min-score-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const index = {
    skills: [
      {
        name: 'ci-runner',
        description: 'Run the test suite in CI.',
        tags: ['ci'],
        projects: [],
        paths: [],
        bytes: 400,
        dir: path.join(root, 'ci-runner'),
      },
      {
        name: 'lint-helper',
        description: 'Fix formatting and test script warnings.',
        tags: ['lint'],
        projects: [],
        paths: [],
        bytes: 400,
        dir: path.join(root, 'lint-helper'),
      },
    ],
  };

  // Even with +100% lift on weak 1-2 word description hits, baseScore < 3 is rejected.
  const evidenceRows = Array.from({ length: 5 }, (_, i) => ({
    runId: `r${i}`,
    kind: 'feature',
    outcome: 'pass',
    rework: 0,
    skills: ['lint-helper'],
  })).concat([{ runId: 'r-fail', kind: 'feature', outcome: 'fail', rework: 1, skills: [] }]);

  assert.equal(skillsRecommend.MIN_SCORE, 3);
  const recs = skillsRecommend.recommend('fix the flaky test', 'feature', {
    index,
    project: 'roostr',
    evidenceRows,
    complianceEntries: [],
  });
  assert.deepEqual(recs, []);

  const taskObj = {
    id: 'fix-flake',
    title: 'fix the flaky test',
    kind: 'feature',
    brief: 'docs/tasks/fix.md',
    report: 'docs/reports/fix.md',
    owns: ['test/flaky.test.js'],
    status: 'pending',
  };
  const cfg = {
    ...config.defaultConfig(),
    skills: { ...config.defaultConfig().skills, enabled: true, auto: true },
  };
  const attached = tasks.resolveSkills(taskObj, cfg, index);
  assert.deepEqual(attached, []);
});

test('explicitly named scoped skills still attach in another repo', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-explicit-scope-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const skillsDir = path.join(root, 'skills');
  makeSkill(skillsDir, 'game-combat', {
    description: 'Combat tuning for the game.',
    tags: ['combat'],
    projects: ['my-game'],
    paths: ['src/combat/'],
  });
  const index = skillsIndex.buildIndex({ roots: [skillsDir], warn: () => {} });

  // Auto recommend filters it out in roostr.
  assert.deepEqual(
    skillsRecommend.recommend('combat tuning', 'feature', { index, project: 'roostr', evidenceRows: [], complianceEntries: [] }),
    []
  );

  // Explicit option on recommend keeps it.
  const explicitRec = skillsRecommend.recommend('unrelated task', 'docs', {
    index,
    project: 'roostr',
    explicit: ['game-combat'],
    evidenceRows: [],
    complianceEntries: [],
  });
  assert.deepEqual(explicitRec.map((s) => s.name), ['game-combat']);

  // Explicit task.skills attaches in tasks.validate, tasks.resolveSkills, and tasks.dispatch.
  const taskObj = {
    id: 'explicit-scope',
    title: 'Unrelated task',
    kind: 'docs',
    brief: 'docs/tasks/a.md',
    report: 'docs/reports/a.md',
    owns: ['docs/a.md'],
    skills: ['game-combat'],
    status: 'pending',
  };
  const validated = tasks.validate({ version: 1, tasks: [taskObj] }, { index });
  assert.deepEqual(validated.errors, []);

  const cfg = {
    ...config.defaultConfig(),
    skills: { ...config.defaultConfig().skills, enabled: true, auto: true },
  };
  const attached = tasks.resolveSkills(taskObj, cfg, index);
  assert.deepEqual(attached.map((s) => s.name), ['game-combat']);

  const taskFile = path.join(root, 'tasks.json');
  const raw = { version: 1, tasks: [taskObj] };
  raw.approval = { approved: true, hash: tasks.planHash(raw) };
  fs.writeFileSync(taskFile, JSON.stringify(raw, null, 2));

  const spawned = [];
  const code = await tasks.dispatch(['--file', taskFile], {
    root: path.join(root, 'wt'),
    cwd: root,
    config: cfg,
    skillsIndex: index,
    ledgerFile: path.join(root, 'ledger.jsonl'),
    stdout: { write: () => {} },
    stderr: { write: () => {} },
    execFile: async () => ({ code: 0, stdout: '', stderr: '' }),
    spawnHeadless: async (opts) => { spawned.push(opts); return { id: opts.id, pid: 1, logFile: path.join(root, 'x.log') }; },
    spawnDeps: { samplePidRssKb: async () => 1 },
  });
  assert.equal(code, 0);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].skills[0].name, 'game-combat');
  assert.match(spawned[0].task, /^Skills: read .*game-combat\/SKILL\.md for game-combat$/m);
});

test('cwd resolves repo name across regular checkouts and linked worktrees', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-cwd-scope-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const repo = path.join(root, 'my-game');
  const worktree = path.join(repo, '.worktrees', 'feat-a');
  fs.mkdirSync(path.join(repo, '.git', 'worktrees', 'feat-a'), { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(repo, '.git', 'worktrees', 'feat-a')}\n`);

  const index = {
    skills: [
      {
        name: 'game-combat',
        description: 'Combat tuning for the game.',
        tags: ['combat'],
        projects: ['my-game'],
        paths: [],
        bytes: 400,
        dir: '/tmp/skills/game-combat',
      },
    ],
  };

  const fromWorktree = skillsRecommend.recommend('combat', 'feature', {
    index,
    cwd: worktree,
    evidenceRows: [],
    complianceEntries: [],
  });
  assert.deepEqual(fromWorktree.map((s) => s.name), ['game-combat']);

  const otherDir = path.join(root, 'other-repo');
  fs.mkdirSync(otherDir, { recursive: true });
  const fromOther = skillsRecommend.recommend('combat', 'feature', {
    index,
    cwd: otherDir,
    evidenceRows: [],
    complianceEntries: [],
  });
  assert.deepEqual(fromOther, []);
});

test('skills recommend CLI accepts --project and --owns filters', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-cli-scope-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const skillsDir = path.join(root, 'skills');
  makeSkill(skillsDir, 'game-combat', {
    description: 'Combat tuning for the game.',
    tags: ['combat'],
    projects: ['my-game'],
    paths: ['src/combat/'],
  });
  const indexFile = path.join(root, 'skills-index.json');
  const built = skillsIndex.buildIndex({ roots: [skillsDir], warn: () => {} });
  skillsIndex.writeIndex(built, indexFile);

  const savedIndex = process.env.ROOSTR_SKILLS_INDEX;
  process.env.ROOSTR_SKILLS_INDEX = indexFile;
  t.after(() => {
    if (savedIndex === undefined) delete process.env.ROOSTR_SKILLS_INDEX;
    else process.env.ROOSTR_SKILLS_INDEX = savedIndex;
  });

  const runCli = (args) => {
    let text = '';
    const code = skillsIndex.main(args, {
      stdout: { write: (s) => { text += s; } },
      stderr: { write: (s) => { text += s; } },
    });
    return { code, json: JSON.parse(text) };
  };

  const miss = runCli(['recommend', '--task', 'combat tuning', '--kind', 'feature', '--project', 'roostr', '--json']);
  assert.equal(miss.code, 0);
  assert.deepEqual(miss.json.skills, []);

  const hitProject = runCli(['recommend', '--task', 'combat tuning', '--kind', 'feature', '--project', 'my-game', '--json']);
  assert.equal(hitProject.code, 0);
  assert.deepEqual(hitProject.json.skills.map((s) => s.name), ['game-combat']);

  const hitOwns = runCli(['recommend', '--task', 'general tuning', '--kind', 'feature', '--project', 'roostr', '--owns', 'src/combat/hit.js', '--json']);
  assert.equal(hitOwns.code, 0);
  assert.deepEqual(hitOwns.json.skills.map((s) => s.name), ['game-combat']);
});

test('dispatch and route hand the recommender the task files, so path scopes work', async () => {
  const index = {
    skills: [{
      name: 'ui-craft', description: 'Dashboard table layout and contrast checks.', tags: ['dashboard', 'layout'],
      projects: [], paths: ['dashboard/src/'], bytes: 400, dir: '/tmp/skills/ui-craft',
    }],
  };
  const cfg = { ...config.defaultConfig(), skills: { ...config.defaultConfig().skills, enabled: true, auto: true } };
  const task = { id: 'a', title: 'dashboard layout', brief: '', kind: 'feature', owns: ['dashboard/src/app.js'] };
  assert.deepEqual(tasks.resolveSkills(task, cfg, index, os.tmpdir()).map((s) => s.name), ['ui-craft']);
  assert.deepEqual(tasks.resolveSkills({ ...task, owns: ['src/tasks.js'] }, cfg, index, os.tmpdir()), []);

  const router = require('../src/router');
  const routed = router.route(
    { task: 'dashboard layout', kind: 'feature', owns: ['dashboard/src/app.js'] },
    { skillsIndex: index, config: cfg, entries: [], cwd: os.tmpdir() },
  );
  assert.deepEqual(routed.skills.map((s) => s.name), ['ui-craft']);
});

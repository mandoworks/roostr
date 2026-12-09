'use strict';
// The post-merge wiki keeper: one docs/low task queued per merged batch, with a
// skip rule for tests, the wiki itself and lockfiles, and a per-day cap.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-wiki-keeper-'));

const tasks = require('../src/tasks');
const wiki = require('../src/wiki');
const config = require('../src/config');

test.after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function fixture(list, { withWiki = true } = {}) {
  const root = fs.mkdtempSync(path.join(tmpRoot, 'repo-'));
  const file = path.join(root, 'docs', 'orchestration', 'tasks.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: 1, plan: 'docs/workflow-upgrade-design.md', tasks: list }, null, 2));
  if (withWiki) {
    const wikiIndex = path.join(root, 'docs', 'wiki', 'index.md');
    fs.mkdirSync(path.dirname(wikiIndex), { recursive: true });
    fs.writeFileSync(wikiIndex, '# wiki\n');
  }
  return { root, file };
}

// Accept deps: a person's environment and a passing verify of this task's run
// at the branch tip the stubbed git reports.
function tipAt(id) {
  const sha = 'b'.repeat(40);
  return {
    env: {},
    execFile: async () => ({ code: 0, stdout: `${sha}\n`, stderr: '' }),
    readLedger: () => [{ event: 'verify', runId: `run-${id}`, task: id, result: 'pass', verifiedSha: sha }],
  };
}

function cfg(keeper = {}) {
  return { ...config.defaultConfig(), wiki: { keeper: { enabled: true, maxPerDay: 6, ...keeper } } };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

const RECOMMEND = () => ({ recommendedModel: 'claude-sonnet', recommendedEffort: 'low', recommendedTool: 'claude' });

test('wiki keeper: skip rule exempts tests, docs/wiki and lockfiles', () => {
  assert.equal(wiki.keeperNeeded([]), false);
  assert.equal(wiki.keeperNeeded(['test/a.test.js']), false);
  assert.equal(wiki.keeperNeeded(['tests/a.test.js']), false);
  assert.equal(wiki.keeperNeeded(['docs/wiki/index.md']), false);
  assert.equal(wiki.keeperNeeded(['package-lock.json']), false);
  assert.equal(wiki.keeperNeeded(['yarn.lock', 'docs/wiki/a.md', 'test/b.test.js']), false);
  assert.equal(wiki.keeperNeeded(['src/tasks.js']), true);
  assert.equal(wiki.keeperNeeded(['test/a.test.js', 'src/a.js']), true);
  assert.equal(wiki.isLockfile('dashboard/package-lock.json'), true);
  assert.equal(wiki.isWikiExempt('docs/wiki/'), true);
  assert.equal(wiki.isWikiExempt('src/board.js'), false);
});

test('config: wiki keeper defaults and normalization', () => {
  const d = config.defaultConfig();
  assert.deepEqual(d.wiki.keeper, { enabled: true, maxPerDay: 6 });

  const custom = config.normalize({ wiki: { keeper: { enabled: false, maxPerDay: 2 } } });
  assert.equal(custom.config.wiki.keeper.enabled, false);
  assert.equal(custom.config.wiki.keeper.maxPerDay, 2);

  const bad = config.normalize({ wiki: { keeper: { maxPerDay: -1 } } });
  assert.equal(bad.config.wiki.keeper.maxPerDay, 6);
  assert.ok(bad.warnings.some((w) => /maxPerDay/.test(w)));

  const notObject = config.normalize({ wiki: 'nope' });
  assert.deepEqual(notObject.config.wiki.keeper, { enabled: true, maxPerDay: 6 });
  assert.ok(notObject.warnings.some((w) => /wiki must be an object/.test(w)));
});

test('wiki keeper: brief tells the worker the page rules, the lint gate and the code boundary', () => {
  const brief = wiki.keeperBrief({
    id: 'wiki-keeper-20261205-1',
    ids: ['t1', 't2'],
    reports: { t1: 'docs/orchestration/reports/t1.md', t2: 'docs/orchestration/reports/t2.md' },
    touched: ['src/tasks.js', 'src/wiki.js'],
    date: '2026-12-05',
  });
  assert.match(brief, /docs\/wiki\/conventions\.md/);
  assert.match(brief, /roostr wiki lint/);
  assert.match(brief, /Date every claim/);
  assert.match(brief, /Never touch code|Do not edit code/);
  assert.match(brief, /`t1`/);
  assert.match(brief, /docs\/orchestration\/reports\/t1\.md/);
  assert.match(brief, /`src\/tasks\.js`/);
  assert.match(brief, /2026-12-05/);
  assert.doesNotMatch(brief, /\u2014/);
});

test('wiki keeper: queues one keeper when the last working task is accepted', async () => {
  const fx = fixture([
    { id: 't1', title: 'A', kind: 'feature', brief: 'docs/orchestration/tasks/t1.md', report: 'docs/orchestration/reports/t1.md', status: 'done', owns: ['src/a.js'] },
    { id: 't2', runId: 'run-t2', title: 'B', kind: 'feature', brief: 'docs/orchestration/tasks/t2.md', report: 'docs/orchestration/reports/t2.md', status: 'working', owns: ['src/b.js'] },
  ]);

  const ledger = [];
  const code = await tasks.acceptTask(['t2', '--file', fx.file], {
    stdout: { write: () => {} },
    stderr: { write: () => {} },
    ...tipAt('t2'),
    ledgerAppend: (e) => ledger.push(e),
    config: cfg(),
    recommend: RECOMMEND,
    touched: ['src/tasks.js', 'test/wiki-keeper.test.js'],
  });
  assert.equal(code, 0);

  const doc = readJson(fx.file);
  const keepers = doc.tasks.filter((t) => Array.isArray(t.keeperFor));
  assert.equal(keepers.length, 1, 'exactly one keeper is queued');
  const keeper = keepers[0];
  assert.equal(keeper.kind, 'docs');
  assert.equal(keeper.effort, 'low');
  assert.equal(keeper.status, 'pending');
  assert.deepEqual([...keeper.keeperFor].sort(), ['t1', 't2']);
  assert.deepEqual(keeper.owns, ['docs/wiki/', keeper.report]);

  // The model came from the recommend path, not a literal in the source.
  assert.equal(keeper.model, 'claude-sonnet');

  // The queued row passes the same schema gate dispatch applies.
  const checked = tasks.validate(doc, { index: null });
  assert.deepEqual(checked.errors, []);

  // The brief exists and carries the merged ids, reports and touched paths.
  const brief = fs.readFileSync(path.join(fx.root, keeper.brief), 'utf8');
  assert.match(brief, /`t1`/);
  assert.match(brief, /`t2`/);
  assert.match(brief, /docs\/orchestration\/reports\/t2\.md/);
  assert.match(brief, /`src\/tasks\.js`/);
  assert.match(brief, /`test\/wiki-keeper\.test\.js`/);
  assert.match(brief, /roostr wiki lint/);

  // The done tasks are marked so a later archive cannot queue a second keeper.
  assert.equal(doc.tasks.find((t) => t.id === 't1').keeperId, keeper.id);
  assert.equal(doc.tasks.find((t) => t.id === 't2').keeperId, keeper.id);

  assert.ok(ledger.some((e) => e.event === 'wiki_keeper' && e.result === 'queued' && e.task === keeper.id));
});

test('wiki keeper: no keeper while another batch task is still working', async () => {
  const fx = fixture([
    { id: 't1', runId: 'run-t1', title: 'A', kind: 'feature', brief: 'b', report: 'r', status: 'working', owns: ['src/a.js'] },
    { id: 't2', title: 'B', kind: 'feature', brief: 'b', report: 'r', status: 'working', owns: ['src/b.js'] },
  ]);
  const code = await tasks.acceptTask(['t1', '--file', fx.file], {
    stdout: { write: () => {} }, stderr: { write: () => {} },
    ...tipAt('t1'),
    ledgerAppend: () => {},
    config: cfg(), recommend: RECOMMEND, touched: ['src/a.js'],
  });
  assert.equal(code, 0);
  const doc = readJson(fx.file);
  assert.equal(doc.tasks.filter((t) => Array.isArray(t.keeperFor)).length, 0);
});

test('wiki keeper: archive queues one keeper for in-scope merged changes', async () => {
  const fx = fixture([
    { id: 't1', title: 'A', kind: 'feature', brief: 'b', report: 'docs/orchestration/reports/t1.md', status: 'done', owns: ['src/a.js'] },
    { id: 't2', title: 'B', kind: 'feature', brief: 'b', report: 'r', status: 'pending', owns: ['src/b.js'] },
  ]);
  const ledger = [];
  let out = '';
  const code = await tasks.archiveTasks(['--file', fx.file, '--json'], {
    stdout: { write: (s) => { out += s; } },
    stderr: { write: () => {} },
    now: () => new Date('2026-12-05T10:00:00.000Z'),
    ledgerAppend: (e) => ledger.push(e),
    config: cfg(),
    recommend: RECOMMEND,
    touched: ['src/tasks.js'],
  });
  assert.equal(code, 0);

  const doc = readJson(fx.file);
  const ids = doc.tasks.map((t) => t.id);
  assert.ok(ids.includes('t2'), 'pending task stays active');
  const keepers = doc.tasks.filter((t) => Array.isArray(t.keeperFor));
  assert.equal(keepers.length, 1);
  assert.deepEqual(keepers[0].keeperFor, ['t1']);
  assert.equal(keepers[0].queuedAt.slice(0, 10), '2026-12-05');
  assert.equal(JSON.parse(out).remaining, 2);
  assert.ok(ledger.some((e) => e.event === 'wiki_keeper' && e.result === 'queued'));
});

test('wiki keeper: archive skips when only tests, docs/wiki or lockfiles changed', async () => {
  const fx = fixture([
    { id: 't1', title: 'Tests', kind: 'tests', brief: 'b', report: 'r', status: 'done', owns: ['test/'] },
  ]);
  const code = await tasks.archiveTasks(['--file', fx.file], {
    stdout: { write: () => {} }, stderr: { write: () => {} },
    now: () => new Date('2026-12-05T10:00:00.000Z'),
    ledgerAppend: () => {},
    config: cfg(), recommend: RECOMMEND,
    touched: ['test/a.test.js', 'docs/wiki/index.md', 'package-lock.json'],
  });
  assert.equal(code, 0);
  const doc = readJson(fx.file);
  assert.equal(doc.tasks.filter((t) => Array.isArray(t.keeperFor)).length, 0);
});

test('wiki keeper: the daily cap records a ledger warning and queues nothing', async () => {
  const seeded = [];
  for (let i = 1; i <= 6; i += 1) {
    seeded.push({
      id: `wiki-keeper-20261205-${i}`, title: 'k', kind: 'docs', status: 'pending', effort: 'low',
      brief: 'b', report: 'r', keeperFor: [`old-${i}`], queuedAt: '2026-12-05T00:00:00.000Z',
    });
  }
  const fx = fixture([
    { id: 't1', title: 'A', kind: 'feature', brief: 'b', report: 'r', status: 'done', owns: ['src/a.js'] },
    ...seeded,
  ]);

  const ledger = [];
  const code = await tasks.archiveTasks(['--file', fx.file], {
    stdout: { write: () => {} }, stderr: { write: () => {} },
    now: () => new Date('2026-12-05T12:00:00.000Z'),
    ledgerAppend: (e) => ledger.push(e),
    config: cfg({ maxPerDay: 6 }),
    recommend: RECOMMEND,
    touched: ['src/a.js'],
  });
  assert.equal(code, 0);

  const doc = readJson(fx.file);
  // t1 is archived; only the six seeded keepers remain active.
  assert.deepEqual(doc.tasks.map((t) => t.id), seeded.map((t) => t.id));
  const warning = ledger.find((e) => e.event === 'warning' && e.kind === 'wiki-keeper');
  assert.ok(warning, 'the cap is recorded as a ledger warning');
  assert.equal(warning.reason, 'daily cap reached');
  assert.equal(warning.cap, 6);
  assert.equal(warning.queuedToday, 6);
});

test('wiki keeper: touched paths come from the merged worktree diff', async () => {
  const root = fs.mkdtempSync(path.join(tmpRoot, 'git-'));
  const git = (args, cwd = root) => tasks.execFileP('git', args, { cwd });
  await git(['init', '-b', 'main']);
  await git(['config', 'user.email', 'test@example.com']);
  await git(['config', 'user.name', 'Test']);
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'a.js'), 'const a = 1;\n');
  fs.mkdirSync(path.join(root, 'docs', 'wiki'), { recursive: true });
  fs.writeFileSync(path.join(root, 'docs', 'wiki', 'index.md'), '# wiki\n');
  await git(['add', '.']);
  await git(['commit', '-m', 'init']);
  const baseSha = (await git(['rev-parse', 'HEAD'])).stdout.trim();

  const wt = path.join(root, '.worktrees', 't1');
  await git(['worktree', 'add', wt, '-b', 'crew/t1']);
  fs.writeFileSync(path.join(wt, 'src', 'a.js'), 'const a = 2;\n');
  await git(['add', '.']);
  await git(['commit', '-m', 'worker']);

  const file = path.join(root, 'docs', 'orchestration', 'tasks.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const raw = {
    version: 1,
    tasks: [{ id: 't1', title: 'A', kind: 'feature', brief: 'b', report: 'r', status: 'done', worktree: wt, baseSha, owns: ['src/a.js'] }],
  };
  fs.writeFileSync(file, JSON.stringify(raw, null, 2));

  const res = await tasks.queueWikiKeeper(raw, {
    file, config: cfg(), now: () => new Date('2026-12-06T00:00:00.000Z'), ledgerAppend: () => {}, recommend: RECOMMEND,
  });
  assert.equal(res.queued, true);
  // The union comes from changedFiles against the recorded merge base.
  assert.deepEqual(res.touched, ['src/a.js']);
  const keeper = raw.tasks.find((t) => Array.isArray(t.keeperFor));
  const brief = fs.readFileSync(path.join(root, keeper.brief), 'utf8');
  assert.match(brief, /`src\/a\.js`/);
  assert.match(brief, /`t1`/);
});

test('wiki keeper: queueWikiKeeper is idempotent for the same merged set', async () => {
  const fx = fixture([
    { id: 't1', title: 'A', kind: 'feature', brief: 'b', report: 'r', status: 'done', owns: ['src/a.js'] },
  ]);
  const raw = readJson(fx.file);
  const first = await tasks.queueWikiKeeper(raw, { file: fx.file, config: cfg(), now: () => new Date('2026-12-05T00:00:00.000Z'), ledgerAppend: () => {}, recommend: RECOMMEND, touched: ['src/a.js'] });
  assert.equal(first.queued, true);
  // The done task carries a keeperId, so a later scan finds nothing new.
  const noop = await tasks.queueWikiKeeper(raw, { file: fx.file, config: cfg(), now: () => new Date('2026-12-05T01:00:00.000Z'), ledgerAppend: () => {}, recommend: RECOMMEND, touched: ['src/a.js'] });
  assert.equal(noop.queued, false);
  assert.equal(noop.reason, 'no merged tasks');
  // Even an explicit merged set that a keeper already covers is refused.
  const second = await tasks.queueWikiKeeper(raw, { file: fx.file, merged: [{ id: 't1', report: 'r' }], config: cfg(), now: () => new Date('2026-12-05T01:00:00.000Z'), ledgerAppend: () => {}, recommend: RECOMMEND, touched: ['src/a.js'] });
  assert.equal(second.queued, false);
  assert.equal(second.reason, 'already queued');
  assert.equal(raw.tasks.filter((t) => Array.isArray(t.keeperFor)).length, 1);
});

test('wiki keeper: disabled config queues nothing', async () => {
  const fx = fixture([
    { id: 't1', title: 'A', kind: 'feature', brief: 'b', report: 'r', status: 'done', owns: ['src/a.js'] },
  ]);
  const raw = readJson(fx.file);
  const res = await tasks.queueWikiKeeper(raw, {
    file: fx.file, config: cfg({ enabled: false }), ledgerAppend: () => {}, recommend: RECOMMEND, touched: ['src/a.js'],
  });
  assert.equal(res.queued, false);
  assert.equal(res.reason, 'disabled');
  assert.equal(raw.tasks.length, 1);
});

test('wiki keeper: a finished keeper never queues a keeper for itself', async () => {
  // Regression, 2026-12-05: accepting wiki-keeper-20261205-1 queued
  // wiki-keeper-20261205-2 for the keeper's own docs/wiki and report edits.
  const fx = fixture([
    { id: 'k1', title: 'Wiki keeper', kind: 'docs', brief: 'b', report: 'docs/orchestration/reports/k1.md', status: 'done', keeperFor: ['t1'] },
  ]);
  const raw = readJson(fx.file);
  const res = await tasks.queueWikiKeeper(raw, {
    file: fx.file, config: cfg(), now: () => new Date('2026-12-05T02:00:00.000Z'), ledgerAppend: () => {}, recommend: RECOMMEND,
    touched: ['docs/wiki/index.md', 'docs/orchestration/reports/k1.md'],
  });
  assert.equal(res.queued, false);
  assert.equal(raw.tasks.filter((t) => Array.isArray(t.keeperFor)).length, 1);
});

test('wiki keeper: task reports alone do not make the wiki stale', () => {
  assert.equal(wiki.isWikiExempt('docs/orchestration/reports/t1.md'), true);
  assert.equal(wiki.keeperNeeded(['docs/orchestration/reports/t1.md', 'docs/wiki/a.md']), false);
  assert.equal(wiki.keeperNeeded(['docs/orchestration/reports/t1.md', 'src/a.js']), true);
});

test('wiki keeper: skips when the repository has no docs/wiki/index.md', async () => {
  const fx = fixture([
    { id: 't1', title: 'A', kind: 'feature', brief: 'b', report: 'r', status: 'done', owns: ['src/a.js'] },
  ], { withWiki: false });
  const raw = readJson(fx.file);
  const res = await tasks.queueWikiKeeper(raw, {
    file: fx.file, config: cfg(), now: () => new Date('2026-12-05T00:00:00.000Z'),
    ledgerAppend: () => {}, recommend: RECOMMEND, touched: ['src/a.js'],
  });
  assert.equal(res.queued, false);
  assert.equal(res.reason, 'no wiki');
  assert.equal(raw.tasks.length, 1);
  assert.equal(raw.tasks[0].keeperId, undefined);
  assert.equal(fs.existsSync(path.join(fx.root, 'docs', 'orchestration', 'tasks')), false);

  // An empty docs/wiki directory without index.md still skips.
  fs.mkdirSync(path.join(fx.root, 'docs', 'wiki'), { recursive: true });
  const resEmpty = await tasks.queueWikiKeeper(raw, {
    file: fx.file, config: cfg(), now: () => new Date('2026-12-05T00:00:00.000Z'),
    ledgerAppend: () => {}, recommend: RECOMMEND, touched: ['src/a.js'],
  });
  assert.equal(resEmpty.queued, false);
  assert.equal(resEmpty.reason, 'no wiki');
  assert.equal(raw.tasks.length, 1);
});

test('wiki keeper: accept and archive queue nothing without docs/wiki/index.md', async () => {
  const fxAccept = fixture([
    { id: 't1', runId: 'run-t1', title: 'A', kind: 'feature', brief: 'b', report: 'r', status: 'working', owns: ['src/a.js'] },
  ], { withWiki: false });
  const acceptLedger = [];
  const acceptCode = await tasks.acceptTask(['t1', '--file', fxAccept.file], {
    stdout: { write: () => {} }, stderr: { write: () => {} },
    ...tipAt('t1'),
    ledgerAppend: (e) => acceptLedger.push(e),
    config: cfg(), recommend: RECOMMEND, touched: ['src/a.js'],
  });
  assert.equal(acceptCode, 0);
  const acceptDoc = readJson(fxAccept.file);
  assert.equal(acceptDoc.tasks.filter((t) => Array.isArray(t.keeperFor)).length, 0);
  assert.equal(acceptDoc.tasks[0].keeperId, undefined);
  assert.equal(acceptLedger.some((e) => e.event === 'wiki_keeper'), false);

  const fxArchive = fixture([
    { id: 't1', title: 'A', kind: 'feature', brief: 'b', report: 'r', status: 'done', owns: ['src/a.js'] },
  ], { withWiki: false });
  const archiveLedger = [];
  const archiveCode = await tasks.archiveTasks(['--file', fxArchive.file], {
    stdout: { write: () => {} }, stderr: { write: () => {} },
    now: () => new Date('2026-12-05T10:00:00.000Z'),
    ledgerAppend: (e) => archiveLedger.push(e),
    config: cfg(), recommend: RECOMMEND, touched: ['src/a.js'],
  });
  assert.equal(archiveCode, 0);
  const archiveDoc = readJson(fxArchive.file);
  assert.equal(archiveDoc.tasks.length, 0);
  assert.equal(archiveLedger.some((e) => e.event === 'wiki_keeper'), false);
});

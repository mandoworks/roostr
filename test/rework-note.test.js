'use strict';
// Rejection notes travel from `tasks reject --note` through tasks.json into the
// next dispatch prompt without voiding plan approval, stay length-capped, and
// clear on accept (or on a later rejection with no note).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-rework-note-'));
const savedEnv = {
  ROOSTR_STATE_DIR: process.env.ROOSTR_STATE_DIR,
  ROOSTR_LEDGER: process.env.ROOSTR_LEDGER,
  ROOSTR_CONFIG: process.env.ROOSTR_CONFIG,
  ROOSTR_REGISTRY: process.env.ROOSTR_REGISTRY,
  CREW_BOARD_SUMMARY: process.env.CREW_BOARD_SUMMARY,
};
process.env.ROOSTR_STATE_DIR = path.join(tmpRoot, 'env-state');
process.env.ROOSTR_LEDGER = path.join(tmpRoot, 'env-state', 'ledger.jsonl');
process.env.ROOSTR_CONFIG = path.join(tmpRoot, 'env-state', 'config.json');
process.env.ROOSTR_REGISTRY = path.join(tmpRoot, 'env-state', 'registry.json');
process.env.CREW_BOARD_SUMMARY = path.join(tmpRoot, 'missing-summary.json');

const tasks = require('../src/tasks');
const config = require('../src/config');

test.after(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

const quiet = { write: () => {} };

function fixture() {
  const repoDir = fs.mkdtempSync(path.join(tmpRoot, 'repo-'));
  const stateDir = fs.mkdtempSync(path.join(tmpRoot, 'state-'));
  const briefRel = 'docs/orchestration/tasks/t1.md';
  const briefAbs = path.join(repoDir, briefRel);
  fs.mkdirSync(path.dirname(briefAbs), { recursive: true });
  fs.writeFileSync(briefAbs, '# t1\n\nImplement the change.\n');
  const taskFile = path.join(repoDir, 'docs', 'orchestration', 'tasks.json');
  const raw = {
    version: 1,
    plan: 'docs/plan.md',
    tasks: [{
      id: 't1',
      title: 'Fix the thing',
      kind: 'feature',
      brief: briefRel,
      report: 'docs/orchestration/reports/t1.md',
      status: 'pending',
      depends_on: [],
      owns: ['src/t1.js'],
      model: 'model-a',
    }],
  };
  raw.approval = {
    approved: true,
    by: 'reviewer',
    at: new Date().toISOString(),
    covers: tasks.COVERS_BRIEFS,
    fieldsHash: tasks.planHash(raw),
    hash: tasks.planHash(raw, { root: repoDir }),
  };
  fs.writeFileSync(taskFile, JSON.stringify(raw, null, 2));

  const prompts = [];
  const err = { text: '' };
  const ledgerFile = path.join(stateDir, 'ledger.jsonl');
  const tip = 'e'.repeat(40);
  const gitAt = (args) => ({ code: 0, stdout: args[0] === 'rev-parse' ? `${tip}\n` : '', stderr: '' });
  const deps = {
    cwd: repoDir,
    file: taskFile,
    env: {},
    keeper: false,
    stdout: quiet,
    stderr: { write: (s) => { err.text += s; } },
    execFile: async () => ({ code: 0, stdout: '', stderr: '', error: null }),
    spawnHeadless: async (opts) => {
      prompts.push(opts.task);
      return { id: opts.id, pid: 1 };
    },
    memory: { recall: async () => ({}), retain: async () => ({}), bankFor: () => null },
    ledgerFile,
    registryOptions: { dir: stateDir },
    registryFile: path.join(stateDir, 'registry.json'),
    config: { ...config.defaultConfig(), headLanguage: 'en' },
    skillsIndex: null,
    drawName: () => null,
    hostSample: () => ({ availableKb: 8 * 1024 * 1024, totalKb: 16 * 1024 * 1024, swapUsedPct: 0, load1: 0.5, cpus: 8 }),
  };
  const readDoc = () => JSON.parse(fs.readFileSync(taskFile, 'utf8'));
  const readTask = () => readDoc().tasks[0];
  const verify = () => tasks.verifyTask(['t1', '--file', taskFile], {
    ...deps,
    verifyCwd: repoDir,
    execFile: async (cmd, args) => (cmd === 'git' ? gitAt(args) : { code: 0, stdout: '', stderr: '' }),
  });
  const accept = (extra = []) => tasks.acceptTask(['t1', '--file', taskFile, ...extra], {
    ...deps,
    execFile: async (cmd, args) => gitAt(args),
  });
  return { repoDir, stateDir, taskFile, prompts, err, deps, readDoc, readTask, verify, accept };
}

test('rework note: reject stores note, preserves plan approval, next dispatch prompts with it, accept clears it', async () => {
  const fx = fixture();
  assert.equal(await tasks.dispatch(['--file', fx.taskFile], fx.deps), 0, fx.err.text);
  assert.equal(fx.prompts.length, 1);
  assert.doesNotMatch(fx.prompts[0], /Previous attempt rejected:/);

  assert.equal(await fx.verify(), 0, fx.err.text);
  const note = 'Add a regression test for empty input\nKeep the public helper exported.';
  assert.equal(await tasks.rejectTask(['t1', '--file', fx.taskFile, '--note', note], fx.deps), 0, fx.err.text);

  const afterReject = fx.readDoc();
  assert.equal(afterReject.tasks[0].status, 'pending');
  assert.equal(afterReject.tasks[0].rejectionNote, note);
  // Stored rejectionNote is a runtime field and must not void a covers:briefs approval.
  assert.equal(tasks.approvalStatus(afterReject, { root: fx.repoDir }).ok, true);

  // Re-dispatch succeeds on the original approval and passes the note to the worker.
  assert.equal(await tasks.dispatch(['--file', fx.taskFile], fx.deps), 0, fx.err.text);
  assert.equal(fx.prompts.length, 2);
  assert.match(fx.prompts[1], /Previous attempt rejected:\nAdd a regression test for empty input\nKeep the public helper exported\./);

  assert.equal(await fx.verify(), 0, fx.err.text);
  assert.equal(await fx.accept(), 0, fx.err.text);

  const afterAccept = fx.readTask();
  assert.equal(afterAccept.status, 'done');
  assert.equal(afterAccept.rejectionNote, undefined);
});

test('rework note: a second reject replaces the note and a reject without --note clears a stale note', async () => {
  const fx = fixture();
  assert.equal(await tasks.dispatch(['--file', fx.taskFile], fx.deps), 0, fx.err.text);
  assert.equal(await tasks.rejectTask(['t1', '--file', fx.taskFile, '--note', 'first problem'], fx.deps), 0, fx.err.text);
  assert.equal(fx.readTask().rejectionNote, 'first problem');

  assert.equal(await tasks.dispatch(['--file', fx.taskFile], fx.deps), 0, fx.err.text);
  assert.equal(await tasks.rejectTask(['t1', '--file', fx.taskFile, '--note', 'second problem'], fx.deps), 0, fx.err.text);
  assert.equal(fx.readTask().rejectionNote, 'second problem');

  assert.equal(await tasks.dispatch(['--file', fx.taskFile], fx.deps), 0, fx.err.text);
  assert.match(fx.prompts[2], /Previous attempt rejected:\nsecond problem/);
  assert.doesNotMatch(fx.prompts[2], /first problem/);

  // Rejecting with no --note clears the previous note so the next retry does not see stale feedback.
  assert.equal(await tasks.rejectTask(['t1', '--file', fx.taskFile], fx.deps), 0, fx.err.text);
  assert.equal(fx.readTask().rejectionNote, undefined);

  assert.equal(await tasks.dispatch(['--file', fx.taskFile], fx.deps), 0, fx.err.text);
  assert.doesNotMatch(fx.prompts[3], /Previous attempt rejected:/);
});

test('rework note: long notes are capped both on store and in buildTaskPrompt, and control chars are stripped', async () => {
  const fx = fixture();
  const max = tasks.REJECTION_NOTE_MAX;
  assert.equal(typeof max, 'number');
  assert.ok(max > 0 && max <= 2000);

  assert.equal(await tasks.dispatch(['--file', fx.taskFile], fx.deps), 0, fx.err.text);
  const rawNote = `line one\r\n\x00\x1bline two ${'x'.repeat(max + 500)}`;
  assert.equal(await tasks.rejectTask(['t1', '--file', fx.taskFile, '--note', rawNote], fx.deps), 0, fx.err.text);

  const stored = fx.readTask().rejectionNote;
  assert.equal(typeof stored, 'string');
  assert.ok(stored.length <= max, `expected stored note <= ${max}, got ${stored.length}`);
  assert.ok(stored.startsWith('line one\nline two '), 'newlines kept, CR and control chars stripped');
  assert.doesNotMatch(stored, /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/);

  // Even a hand-edited overlong note in the task object is capped by buildTaskPrompt.
  const huge = 'y'.repeat(max + 400);
  const prompt = tasks.buildTaskPrompt({
    title: 'Fix',
    brief: 'docs/b.md',
    report: 'docs/r.md',
    rejectionNote: huge,
  }, fx.repoDir, []);
  const marker = 'Previous attempt rejected:\n';
  const idx = prompt.indexOf(marker);
  assert.ok(idx >= 0, 'prompt includes rejection heading');
  const body = prompt.slice(idx + marker.length).split('\n\n')[0];
  assert.equal(body.length, max);
});

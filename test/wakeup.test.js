'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const wakeup = require('../src/wakeup');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-wakeup-test-'));
}

test('dispatchWakeup: writes durable JSONL drop with expected fields and permissions', async () => {
  wakeup.resetDedupe();
  const dir = makeTempDir();
  const res = await wakeup.dispatchWakeup('worker.done', {
    id: 'w-101',
    owner: 'orchestrator',
    state: 'done',
    task: 'build feature',
    cwd: '/tmp/repo',
    logFile: '/tmp/w-101.log',
  }, {
    wakeupsDir: dir,
    now: 1700000000000,
    herdr: { isAvailable: async () => false },
  });

  assert.equal(res.dropped, true);
  assert.equal(res.nudged, false);
  assert.equal(res.deduped, false);

  const file = path.join(dir, 'orchestrator.jsonl');
  assert.equal(fs.existsSync(file), true);
  const mode = fs.statSync(file).mode & 0o777;
  assert.equal(mode, 0o600);

  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  const record = JSON.parse(lines[0]);
  assert.deepEqual(record, {
    ts: '2023-11-14T22:13:20.000Z',
    event: 'worker.done',
    workerId: 'w-101',
    owner: 'orchestrator',
    state: 'done',
    task: 'build feature',
    cwd: '/tmp/repo',
    logFile: '/tmp/w-101.log',
  });
});

test('dispatchWakeup: deduplicates by (workerId, event) in memory', async () => {
  wakeup.resetDedupe();
  const dir = makeTempDir();
  const opts = {
    wakeupsDir: dir,
    herdr: { isAvailable: async () => false },
  };
  const worker = { id: 'w-202', owner: 'lead', state: 'failed', task: 'fix bug' };

  const first = await wakeup.dispatchWakeup('worker.failed', worker, opts);
  const second = await wakeup.dispatchWakeup('worker.failed', worker, opts);
  const differentEvent = await wakeup.dispatchWakeup('worker.done', { ...worker, state: 'done' }, opts);

  assert.equal(first.dropped, true);
  assert.equal(first.deduped, false);
  assert.equal(second.dropped, false);
  assert.equal(second.deduped, true);
  assert.equal(differentEvent.dropped, true);
  assert.equal(differentEvent.deduped, false);

  const lines = fs.readFileSync(path.join(dir, 'lead.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
});

test('dispatchWakeup: sends active nudge when matching orchestrator is idle', async () => {
  wakeup.resetDedupe();
  const dir = makeTempDir();
  const prompts = [];

  const res = await wakeup.dispatchWakeup('worker.done', {
    id: 'w-303',
    owner: 'roman',
    state: 'done',
    task: 'pkg-wakeup',
  }, {
    wakeupsDir: dir,
    herdr: {
      isAvailable: async () => true,
      snapshot: async () => ({
        agents: [{ pane_id: 'pane-9', agent: 'claude', name: 'roman', status: 'idle' }],
        panes: [{ pane_id: 'pane-9', label: 'roman' }],
      }),
      promptAgent: async (paneId, text) => {
        prompts.push({ paneId, text });
      },
    },
  });

  assert.equal(res.dropped, true);
  assert.equal(res.nudged, true);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].paneId, 'pane-9');
  assert.equal(
    prompts[0].text,
    'roostr wakeup: worker w-303 is done (pkg-wakeup). Check its report/log and continue.'
  );
});

test('dispatchWakeup: skips nudge when matching orchestrator is working', async () => {
  wakeup.resetDedupe();
  const dir = makeTempDir();
  const prompts = [];

  const res = await wakeup.dispatchWakeup('worker.blocked', {
    id: 'w-404',
    owner: 'roman',
    state: 'waiting-approval',
    task: 'deploy',
  }, {
    wakeupsDir: dir,
    herdr: {
      isAvailable: async () => true,
      snapshot: async () => ({
        agents: [{ pane_id: 'pane-9', agent: 'claude', name: 'roman', status: 'working' }],
        panes: [{ pane_id: 'pane-9', label: 'roman' }],
      }),
      promptAgent: async (paneId, text) => {
        prompts.push({ paneId, text });
      },
    },
  });

  assert.equal(res.dropped, true);
  assert.equal(res.nudged, false);
  assert.equal(prompts.length, 0);
});

test('dispatchWakeup: degrades silently when Herdr throws or is offline', async () => {
  wakeup.resetDedupe();
  const dir = makeTempDir();

  const res = await wakeup.dispatchWakeup('worker.failed', {
    id: 'w-505',
    owner: 'orchestrator',
    state: 'failed',
    task: 'lint',
  }, {
    wakeupsDir: dir,
    herdr: {
      isAvailable: async () => {
        throw new Error('herdr socket offline');
      },
    },
  });

  assert.equal(res.dropped, true);
  assert.equal(res.nudged, false);
  assert.equal(fs.existsSync(path.join(dir, 'orchestrator.jsonl')), true);
});

test('dispatchWakeup: honours ROOSTR_STATE_DIR so tests never write to ~/.roostr', async () => {
  wakeup.resetDedupe();
  const dir = makeTempDir();
  const previous = process.env.ROOSTR_STATE_DIR;
  process.env.ROOSTR_STATE_DIR = dir;
  try {
    assert.equal(wakeup.wakeupsDir(), path.join(dir, 'wakeups'));
    const res = await wakeup.dispatchWakeup('worker.done', {
      id: 'w-606',
      owner: 'dada',
      state: 'done',
    }, {
      herdr: { isAvailable: async () => false },
    });
    assert.equal(res.dropped, true);
    assert.equal(fs.existsSync(path.join(dir, 'wakeups', 'dada.jsonl')), true);
  } finally {
    if (previous === undefined) delete process.env.ROOSTR_STATE_DIR;
    else process.env.ROOSTR_STATE_DIR = previous;
  }
});

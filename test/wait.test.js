'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { SETTLED_STATES, parseArgs, waitForWorkers, main } = require('../src/wait');

test('SETTLED_STATES contains done, failed, waiting-approval', () => {
  assert.deepEqual([...SETTLED_STATES].sort(), ['done', 'failed', 'waiting-approval']);
});

test('parseArgs defaults to any for --owner and all for explicit ids', () => {
  const ownerOnly = parseArgs(['--owner', 'roman', '--json']);
  assert.equal(ownerOnly.owner, 'roman');
  assert.equal(ownerOnly.mode, 'any');
  assert.equal(ownerOnly.json, true);

  const idsOnly = parseArgs(['w1', 'w2']);
  assert.deepEqual(idsOnly.ids, ['w1', 'w2']);
  assert.equal(idsOnly.mode, 'all');

  const ownerAll = parseArgs(['--owner', 'roman', '--all']);
  assert.equal(ownerAll.mode, 'all');

  const idsAny = parseArgs(['w1', 'w2', '--any', '--interval', '10']);
  assert.equal(idsAny.mode, 'any');
  assert.equal(idsAny.intervalMs, 50); // min clamped to 50ms
});

test('waitForWorkers settles immediately when worker is already done', async () => {
  const workers = [
    { id: 'w1', state: 'done', owner: 'roman', task: 'build', cwd: '/tmp/a', logFile: '/tmp/a.log', session: 's1' },
  ];
  const res = await waitForWorkers(
    { ids: ['w1'], mode: 'all', intervalMs: 50 },
    { listWorkers: () => workers }
  );
  assert.equal(res.exitCode, 0);
  assert.equal(res.status, 'settled');
  assert.equal(res.settled.length, 1);
  assert.equal(res.settled[0].id, 'w1');
  assert.equal(res.settled[0].state, 'done');
  assert.deepEqual(res.pending, []);
});

test('waitForWorkers waits for delayed transition (working -> done / waiting-approval)', async () => {
  let calls = 0;
  const listWorkers = () => {
    calls += 1;
    return [
      { id: 'w1', state: calls >= 3 ? 'done' : 'working', owner: 'Roman' },
      { id: 'w2', state: calls >= 2 ? 'waiting-approval' : 'working', owner: 'roman' },
    ];
  };

  const anyRes = await waitForWorkers(
    { owner: 'roman', mode: 'any', intervalMs: 50 },
    { listWorkers }
  );
  assert.equal(anyRes.exitCode, 0);
  assert.equal(anyRes.settled[0].id, 'w2');
  assert.equal(anyRes.settled[0].state, 'waiting-approval');
  assert.deepEqual(anyRes.pending, ['w1']);

  calls = 0;
  const allRes = await waitForWorkers(
    { owner: 'roman', mode: 'all', intervalMs: 50 },
    { listWorkers }
  );
  assert.equal(allRes.exitCode, 0);
  assert.equal(allRes.settled.length, 2);
  assert.deepEqual(allRes.pending, []);
});

test('waitForWorkers excludes role=orchestrator and archived=true when filtering by --owner', async () => {
  const workers = [
    { id: 'orch-1', role: 'orchestrator', state: 'working', owner: 'roman' },
    { id: 'old-1', archived: true, state: 'done', owner: 'roman' },
    { id: 'w-other', state: 'done', owner: 'other' },
  ];
  const res = await waitForWorkers(
    { owner: 'roman', mode: 'any', intervalMs: 50 },
    { listWorkers: () => workers }
  );
  assert.equal(res.exitCode, 2);
  assert.equal(res.status, 'no-match');
});

test('waitForWorkers returns exitCode 2 when explicit ids do not match', async () => {
  const res = await waitForWorkers(
    { ids: ['missing-1'], mode: 'all', intervalMs: 50 },
    { listWorkers: () => [] }
  );
  assert.equal(res.exitCode, 2);
  assert.equal(res.status, 'no-match');
});

test('waitForWorkers returns exitCode 124 on timeout', async () => {
  const workers = [{ id: 'w1', state: 'working', owner: 'roman' }];
  const res = await waitForWorkers(
    { ids: ['w1'], mode: 'all', intervalMs: 50, timeoutSec: 0.08 },
    { listWorkers: () => workers }
  );
  assert.equal(res.exitCode, 124);
  assert.equal(res.status, 'timeout');
  assert.deepEqual(res.pending, ['w1']);
});

test('waitForWorkers --owner --any ignores stale settled workers when active ones exist', async () => {
  let calls = 0;
  const listWorkers = () => {
    calls += 1;
    return [
      { id: 'w-old', state: 'done', owner: 'alex' },
      { id: 'w-live', state: calls >= 2 ? 'done' : 'working', owner: 'alex' },
    ];
  };

  const res = await waitForWorkers(
    { owner: 'alex', mode: 'any', intervalMs: 50 },
    { listWorkers }
  );
  assert.equal(res.exitCode, 0);
  assert.equal(res.status, 'settled');
  assert.equal(calls, 2);
  assert.deepEqual(res.settled.map((w) => w.id), ['w-live']);
});

test('waitForWorkers --owner --any still settles immediately when all matching workers are settled', async () => {
  const workers = [
    { id: 'w-1', state: 'done', owner: 'alex' },
    { id: 'w-2', state: 'failed', owner: 'alex' },
  ];
  const res = await waitForWorkers(
    { owner: 'alex', mode: 'any', intervalMs: 50 },
    { listWorkers: () => workers }
  );
  assert.equal(res.exitCode, 0);
  assert.equal(res.status, 'settled');
  assert.deepEqual(res.settled.map((w) => w.id).sort(), ['w-1', 'w-2']);
});

test('parseArgs and waitForWorkers --active filters out already-settled workers', async () => {
  const parsed = parseArgs(['--owner', 'alex', '--active']);
  assert.equal(parsed.activeOnly, true);

  const onlySettled = await waitForWorkers(
    { owner: 'alex', activeOnly: true, intervalMs: 50 },
    { listWorkers: () => [{ id: 'w-old', state: 'done', owner: 'alex' }] }
  );
  assert.equal(onlySettled.exitCode, 2);
  assert.equal(onlySettled.status, 'no-match');

  let calls = 0;
  const mixed = await waitForWorkers(
    { owner: 'alex', activeOnly: true, mode: 'any', intervalMs: 50 },
    {
      listWorkers: () => {
        calls += 1;
        return [
          { id: 'w-old', state: 'done', owner: 'alex' },
          { id: 'w-live', state: calls >= 2 ? 'done' : 'working', owner: 'alex' },
        ];
      },
    }
  );
  assert.equal(mixed.exitCode, 0);
  assert.deepEqual(mixed.settled.map((w) => w.id), ['w-live']);
});

test('main: --any with no ids or owner warns that it watches every worker', async () => {
  const err = [];
  const code = await main(['--any', '--json'], {
    stdout: { write: () => {} },
    stderr: { write: (m) => err.push(m) },
    listWorkers: () => [{ id: 'w1', state: 'done', owner: 'alex' }],
  });
  assert.equal(code, 0);
  assert.match(err.join(''), /watching every worker in the registry/);
});

test('main: --any scoped by an owner does not warn', async () => {
  const err = [];
  const code = await main(['--any', '--owner', 'alex', '--json'], {
    stdout: { write: () => {} },
    stderr: { write: (m) => err.push(m) },
    listWorkers: () => [{ id: 'w1', state: 'done', owner: 'alex' }],
  });
  assert.equal(code, 0);
  assert.equal(err.join(''), '');
});

test('skills/roostr/SKILL.md is <= 8192 bytes and has no em-dashes', () => {
  const skillPath = path.join(__dirname, '..', 'skills', 'roostr', 'SKILL.md');
  const buf = fs.readFileSync(skillPath);
  assert.ok(buf.length <= 8192, `SKILL.md is ${buf.length} bytes, expected <= 8192`);
  const text = buf.toString('utf8');
  assert.ok(!text.includes('\u2014'), 'SKILL.md must not contain em-dash characters');
});

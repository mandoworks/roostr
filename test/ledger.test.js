'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ledger = require('../src/ledger');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-board-ledger-'));
process.env.CREW_BOARD_LEDGER = path.join(tmpRoot, 'none.jsonl');
process.env.CREW_BOARD_SUMMARY = path.join(tmpRoot, 'missing-summary.json');
process.env.CREW_BOARD_MODELS = path.join(tmpRoot, 'missing-models.json');
// The runtime setup config is user state; keep the test on defaults.
process.env.ROOSTR_CONFIG = path.join(tmpRoot, 'config.json');

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function withLedger(file, fn) {
  const savedCrew = process.env.CREW_BOARD_LEDGER;
  const savedRoostr = process.env.ROOSTR_LEDGER;
  process.env.CREW_BOARD_LEDGER = file;
  process.env.ROOSTR_LEDGER = file;
  try {
    return fn();
  } finally {
    if (savedCrew === undefined) delete process.env.CREW_BOARD_LEDGER;
    else process.env.CREW_BOARD_LEDGER = savedCrew;
    if (savedRoostr === undefined) delete process.env.ROOSTR_LEDGER;
    else process.env.ROOSTR_LEDGER = savedRoostr;
  }
}

test('ledger: append and read entries, mode 0600, directory 0700', () => {
  const file = path.join(tmpRoot, 'state', 'orchestration.jsonl');
  withLedger(file, () => {
    ledger.append({ at: '2026-11-01T00:00:00.000Z', event: 'spawn', runId: 'r1' }, file);
    ledger.append({ at: '2026-11-01T00:01:00.000Z', event: 'outcome', runId: 'r1', outcome: 'pass' }, file);
    const entries = ledger.readEntries(file);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].runId, 'r1');
    assert.equal(entries[1].event, 'outcome');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
  });
});

test('ledger: a missing file reads as empty', () => {
  assert.deepEqual(ledger.readEntries(path.join(tmpRoot, 'missing.jsonl')), []);
});

test('ledger: a malformed line is skipped, not fatal', () => {
  const file = path.join(tmpRoot, 'malformed.jsonl');
  fs.writeFileSync(file, 'not json\n{"event":"spawn","runId":"ok"}\n\n[1,2]\n');
  assert.deepEqual(ledger.readEntries(file), [{ event: 'spawn', runId: 'ok' }]);
});

test('ledger: spawn fills the recommendation and outcome joins by run id', () => {
  const file = path.join(tmpRoot, 'join.jsonl');
  withLedger(file, () => {
    const { entry: spawnEntry } = ledger.spawn({ paneId: 'w1:p2', task: 'fix the login timeout' }, file);
    assert.ok(spawnEntry.runId);
    assert.equal(spawnEntry.event, 'spawn');
    assert.equal(spawnEntry.kind, 'feature');
    // Nothing was passed, so the advisor's pick stays in recommended* only.
    assert.equal(spawnEntry.tier, null);
    assert.equal(spawnEntry.effort, null);
    assert.equal(spawnEntry.model, null);
    assert.equal(spawnEntry.recommendedEffort, 'medium');
    assert.equal(spawnEntry.recommendedTier, 'balanced');
    assert.equal(spawnEntry.outcome, null);

    const out = ledger.outcome({
      runId: spawnEntry.runId,
      result: 'pass',
      rework: '1',
      cost: '0.42',
      note: 'tests green',
    }, file);
    assert.equal(out.outcome, 'pass');
    assert.equal(out.rework, 1);
    assert.equal(out.cost, 0.42);
    assert.equal(out.note, 'tests green');
    assert.ok(Number.isFinite(out.durationMs));

    const entries = ledger.readEntries(file);
    assert.equal(entries.length, 2);
    assert.equal(entries[1].runId, spawnEntry.runId);
  });
});

test('ledger: unknown run id and duplicate outcomes are refused', () => {
  const file = path.join(tmpRoot, 'dupes.jsonl');
  withLedger(file, () => {
    assert.throws(() => ledger.outcome({ runId: 'nope', result: 'pass' }, file), /unknown run id/);
    const { entry } = ledger.spawn({ paneId: 'w1:p2', task: 'format markdown files' }, file);
    ledger.outcome({ runId: entry.runId, result: 'pass' }, file);
    assert.throws(() => ledger.outcome({ runId: entry.runId, result: 'fail' }, file), /already has an outcome/);
  });
});

test('ledger: spawn and outcome validate inputs', () => {
  const file = path.join(tmpRoot, 'validation.jsonl');
  withLedger(file, () => {
    assert.throws(() => ledger.spawn({ task: 'no pane' }, file), /pane id is required/);
    assert.throws(() => ledger.spawn({ paneId: 'w1:p2' }, file), /task is required/);
    assert.throws(() => ledger.spawn({ paneId: 'w1:p2', task: 'x', tier: 'turbo' }, file), /unknown tier/);
    assert.throws(() => ledger.spawn({ paneId: 'w1:p2', task: 'x', effort: 'turbo' }, file), /unknown effort/);
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
      assert.ok(ledger.recordSpawn({ paneId: 'w1:p2', task: 'x', effort }, file).entry.runId);
    }
  });
});

test('ledger: spawn main prints a run id and writes one entry', () => {
  const file = path.join(tmpRoot, 'cli-spawn.jsonl');
  withLedger(file, () => {
    const savedLog = console.log;
    const logs = [];
    console.log = (msg) => logs.push(msg);
    try {
      const code = ledger.main(['spawn', '--pane', 'w1:p2', '--task', 'fix the login timeout']);
      assert.equal(code, 0);
    } finally {
      console.log = savedLog;
    }
    assert.ok(logs[0].includes('run:'));
    assert.ok(logs[0].includes('tier:'));
    const entries = ledger.readEntries(file);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].event, 'spawn');
    assert.equal(entries[0].paneId, 'w1:p2');
  });
});

test('ledger: outcome main accepts the documented flags', () => {
  const file = path.join(tmpRoot, 'cli-outcome.jsonl');
  withLedger(file, () => {
    const { entry } = ledger.spawn({ paneId: 'w1:p2', task: 'format markdown files' }, file);
    const savedLog = console.log;
    console.log = () => {};
    try {
      const code = ledger.main(['outcome', '--run', entry.runId, '--result', 'pass', '--rework', '0', '--cost', '0.1', '--note', 'done']);
      assert.equal(code, 0);
    } finally {
      console.log = savedLog;
    }
    const out = ledger.readEntries(file).find((e) => e.event === 'outcome');
    assert.equal(out.outcome, 'pass');
    assert.equal(out.cost, 0.1);
    assert.equal(out.note, 'done');
  });
});

test('ledger: spawn main reports usage when required flags are missing', () => {
  const file = path.join(tmpRoot, 'cli-usage.jsonl');
  withLedger(file, () => {
    const savedErr = console.error;
    console.error = () => {};
    try {
      assert.equal(ledger.main(['spawn', '--pane', 'w1:p2']), 2);
    } finally {
      console.error = savedErr;
    }
  });
});

test('ledger: a read only state dir fails clearly', { skip: process.getuid && process.getuid() === 0 }, () => {
  const dir = path.join(tmpRoot, 'readonly');
  fs.mkdirSync(dir, { recursive: true });
  fs.chmodSync(dir, 0o500);
  const file = path.join(dir, 'orchestration.jsonl');
  try {
    assert.throws(() => ledger.spawn({ paneId: 'w1:p2', task: 'fix it' }, file));
  } finally {
    fs.chmodSync(dir, 0o700);
  }
});

test('ledger: refuses to write to the real default ledger during tests', () => {
  const savedHome = process.env.HOME;
  const savedCtx = process.env.NODE_TEST_CONTEXT;
  const fakeHome = path.join(path.sep, 'roostr-test-guard-home');
  process.env.HOME = fakeHome;
  process.env.NODE_TEST_CONTEXT = 'test';
  try {
    const realDefault = path.join(fakeHome, '.roostr', 'orchestration.jsonl');
    assert.throws(
      () => ledger.append({ at: '2026-11-01T00:00:00.000Z', event: 'spawn', runId: 'r-guard' }, realDefault),
      /refusing to write to real ledger during tests/
    );
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedCtx === undefined) delete process.env.NODE_TEST_CONTEXT;
    else process.env.NODE_TEST_CONTEXT = savedCtx;
  }
});

test('ledger: spawn populates schema v2 fields', () => {
  const file = path.join(tmpRoot, 'schema-v2.jsonl');
  withLedger(file, () => {
    const { entry } = ledger.spawn({
      paneId: 'w1:p9',
      task: 'add unit tests',
      tool: 'opencode',
      recommendedSkills: ['roostr', 'smoke-check'],
      overridden: { model: true },
      explored: true,
      propensity: 0.25,
      policyVersion: 'v2-bandit',
    }, file);
    assert.equal(entry.schema, 2);
    assert.equal(entry.tool, 'opencode');
    assert.equal(entry.recommendedTool, 'claude');
    assert.equal(entry.recommendedModel, null);
    assert.deepEqual(entry.recommendedSkills, ['roostr', 'smoke-check']);
    assert.deepEqual(entry.overridden, { model: true });
    assert.equal(entry.explored, true);
    assert.equal(entry.propensity, 0.25);
    assert.equal(entry.policyVersion, 'v2-bandit');
  });
});

test('ledger: doctor counts rows and quarantines test pollution', () => {
  const dir = path.join(tmpRoot, 'doctor');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'orchestration.jsonl');
  const rows = [
    { event: 'spawn', runId: 'clean-1', name: 'worker-1', skills: [{ name: 'roostr' }], outcome: null },
    { event: 'outcome', runId: 'clean-1', outcome: 'pass' },
    { event: 'spawn', runId: 'poll-1', name: 'mac-doc', skills: null, outcome: null },
    { event: 'spawn', runId: 'poll-2', name: 'worker-2', skills: [{ name: 'aaa' }], outcome: null },
    { event: 'spawn', runId: 'poll-3', name: 'worker-3', skills: ['bbb'], outcome: null },
  ];
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', { mode: 0o600 });

  const dry = ledger.doctor({ file });
  assert.equal(dry.total, 5);
  assert.equal(dry.polluted, 3);
  assert.equal(dry.clean, 2);
  assert.equal(dry.labeled, 1);
  assert.equal(dry.quarantined, 0);
  assert.equal(dry.quarantineFile, null);
  assert.equal(ledger.readEntries(file).length, 5);

  const logs = [];
  const savedLog = console.log;
  console.log = (msg) => logs.push(msg);
  try {
    const code = ledger.main(['doctor', '--quarantine', '--file', file, '--json']);
    assert.equal(code, 0);
  } finally {
    console.log = savedLog;
  }

  const report = JSON.parse(logs[0]);
  assert.equal(report.total, 5);
  assert.equal(report.polluted, 3);
  assert.equal(report.clean, 2);
  assert.equal(report.labeled, 1);
  assert.equal(report.quarantined, 3);
  assert.equal(report.quarantineFile, path.join(dir, 'orchestration.quarantine.jsonl'));

  const cleanEntries = ledger.readEntries(file);
  assert.equal(cleanEntries.length, 2);
  assert.deepEqual(cleanEntries.map((e) => e.runId), ['clean-1', 'clean-1']);

  const qEntries = ledger.readEntries(report.quarantineFile);
  assert.equal(qEntries.length, 3);
  assert.deepEqual(qEntries.map((e) => e.runId), ['poll-1', 'poll-2', 'poll-3']);
  assert.equal(fs.statSync(report.quarantineFile).mode & 0o777, 0o600);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

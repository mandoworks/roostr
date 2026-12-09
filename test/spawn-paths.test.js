'use strict';
// Truthful spawn rows on the TUI spawn drawer and dashboard effort validation.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-spawn-paths-'));
process.env.ROOSTR_STATE_DIR = path.join(tmpRoot, 'state');
process.env.ROOSTR_LEDGER = path.join(tmpRoot, 'default-ledger.jsonl');
process.env.ROOSTR_CONFIG = path.join(tmpRoot, 'config.json');
process.env.ROOSTR_GOVERNOR = 'off';

const config = require('../src/config');
const ledger = require('../src/ledger');
const views = require('../src/board/views');
const bridge = require('../dashboard/src/registry-bridge');

after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

function sink() {
  const s = { text: '', write: (chunk) => { s.text += chunk; return true; } };
  return s;
}

function unwritable() {
  const blocker = path.join(tmpRoot, 'blocker');
  fs.writeFileSync(blocker, '');
  return path.join(blocker, 'ledger.jsonl');
}

test('tui spawnLaunch creates runId first, passes it, and writes a truthful spawn row', async () => {
  const ledgerFile = path.join(tmpRoot, 'tui-ok.jsonl');
  const st = views.spawnState({
    task: 'ship the feature',
    kind: 'feature',
    tasks: [],
    t3Available: false,
    tool: 'opencode',
    effort: 'high',
    recommendation: {
      kind: 'feature',
      recommendedTool: 'agy',
      recommendedModel: null,
      recommendedEffort: 'medium',
      recommendedTier: 'balanced',
    },
  });
  let seen = null;
  const r = await views.spawnLaunch(st, {
    ledgerFile,
    spawnHeadless: async (opts) => {
      seen = opts;
      return { id: 'w_tui_1', pid: 101, state: 'working' };
    },
  });
  assert.equal(r.ok, true);
  assert.ok(seen.runId, 'spawnHeadless must receive a runId');
  assert.equal(seen.model, null);
  const rows = ledger.readEntries(ledgerFile);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].runId, seen.runId);
  assert.equal(rows[0].paneId, 'w_tui_1');
  assert.equal(rows[0].tool, 'opencode');
  assert.equal(rows[0].model, null);
  assert.equal(rows[0].tier, null);
  assert.equal(rows[0].effortRequested, 'high');
  assert.equal(rows[0].effortEffective, 'n/a');
  assert.equal(rows[0].effort, null);
  assert.equal(rows[0].task, 'w_tui_1');
  assert.doesNotMatch(fs.readFileSync(ledgerFile, 'utf8'), /ship the feature/, 'the prompt is never stored');
});

test('tui spawnLaunch with t3 records t3Options effortEffective', async () => {
  const ledgerFile = path.join(tmpRoot, 'tui-t3.jsonl');
  const st = views.spawnState({
    task: 't3 task',
    kind: 'feature',
    tasks: [],
    t3Available: true,
    t3Providers: [{ provider: 'codex', models: [{ slug: 'gpt-a', name: 'GPT A', options: [] }] }],
    tool: 't3',
    effort: 'high',
  });
  let seen = null;
  const r = await views.spawnLaunch(st, {
    ledgerFile,
    spawnHeadless: async (opts) => {
      seen = opts;
      return { id: 'w_tui_t3', pid: 102, state: 'working' };
    },
  });
  assert.equal(r.ok, true);
  assert.ok(seen.runId);
  const [row] = ledger.readEntries(ledgerFile);
  assert.equal(row.runId, seen.runId);
  assert.equal(row.tool, 't3');
  assert.equal(row.effortEffective, 'high');
  assert.equal(row.effort, 'high');
});

test('tui spawnLaunch writes no ledger row when spawn fails', async () => {
  const ledgerFile = path.join(tmpRoot, 'tui-fail.jsonl');
  const st = views.spawnState({ task: 'broken', kind: 'feature', tasks: [], t3Available: false, tool: 'claude' });
  const r = await views.spawnLaunch(st, {
    ledgerFile,
    spawnHeadless: async () => ({ error: 'refused' }),
  });
  assert.equal(r.ok, false);
  assert.deepEqual(ledger.readEntries(ledgerFile), []);
});

test('tui spawnLaunch reports a failed ledger write without killing the worker', async () => {
  const st = views.spawnState({ task: 'unwritable', kind: 'feature', tasks: [], t3Available: false, tool: 'claude', effort: 'medium' });
  const stderr = sink();
  const r = await views.spawnLaunch(st, {
    ledgerFile: unwritable(),
    stderr,
    spawnHeadless: async () => ({ id: 'w_tui_alive', pid: 202, state: 'working' }),
  });
  assert.equal(r.ok, true);
  assert.equal(st.launched.id, 'w_tui_alive');
  assert.match(stderr.text, /spawn row not written/);
  assert.match(st.status, /spawn row not written/);
});

test('dashboard bridge SPAWN_EFFORTS and spawnWorker accept every config.EFFORTS value', async () => {
  for (const eff of config.EFFORTS) {
    assert.ok(bridge.SPAWN_EFFORTS.includes(eff), `SPAWN_EFFORTS missing ${eff}`);
  }
  const dir = path.join(tmpRoot, 'dash-max');
  fs.mkdirSync(dir, { recursive: true });
  let seen = null;
  const res = await bridge.spawnWorker(dir, { task: 'deep work', tool: 'claude', effort: 'max' }, {
    governor: { canSpawn: () => ({ allowed: true }) },
    spawnHeadless: async (opts) => { seen = opts; return { id: 'w_max', pid: 303, state: 'working' }; },
  });
  assert.equal(res.ok, true, res.error);
  assert.equal(seen.effort, 'max');
  const [row] = ledger.readEntries(path.join(dir, 'orchestration.jsonl'));
  assert.equal(row.effortRequested, 'max');
  assert.equal(row.effortEffective, 'max');
});

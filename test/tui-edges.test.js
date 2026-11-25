'use strict';

// pkg-p7-tui-edges
//
// The remaining pane-era edges of the worker board: a hibernated row reads as
// asleep instead of a zero measurement, the T3 capabilities menu is cached and
// never spawns a child inside a frame, and a T3 launch is preflighted before it
// can create a row.

process.env.TZ = 'UTC';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Keep the state dir inside a scratch tree: detailBox reads a log tail beside it.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-tui-edges-'));
process.env.ROOSTR_STATE_DIR = root;

const board = require('../src/board');
const views = require('../src/board/views');
const ui = require('../src/ui');

const NOW = Date.UTC(2026, 10, 25, 9, 30);

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function registryRow(patch = {}) {
  return {
    id: 'worker-1', owner: 'ana', host: 'ovh', kind: 'opencode', task: 'build the thing',
    state: 'working', mode: 'headless', role: 'worker', parentId: null,
    lastHeartbeat: new Date(NOW - 5e3).toISOString(), startedAt: new Date(NOW - 60e3).toISOString(),
    rssKb: 524288, model: 'claude-opus-5-5', effort: 'high', pid: 4321, command: 'opencode run build the thing',
    ...patch,
  };
}

function build(registry, extra = {}) {
  return board.buildModel({
    snap: { workspaces: [{ workspace_id: 'w1', label: 'app' }], panes: [], agents: [] },
    agents: [],
    mem: { tags: {}, status: {} },
    registry,
    now: NOW,
    ...extra,
  });
}

test('hibernated: the state cell and detail box say hibernated, RAM reads sleeping', () => {
  ui.setColor(false);
  const m = build([registryRow({ id: 'asleep-1', state: 'waiting-approval', hibernated: true, rssKb: 0, pid: null })]);
  const row = m.rows.find((r) => r.paneId === 'asleep-1');
  assert.equal(row.hibernated, true);

  const cells = board.rowCells(row, false);
  assert.match(cells.state.text, /hibernated/);
  assert.equal(cells.ram.text, 'sleeping');

  const out = board.render(m, { width: 200, view: 'line' });
  assert.match(out, /hibernated/);
  assert.match(out, /sleeping/);
  assert.ok(!/0B/.test(out), 'RAM never renders as 0B');
  assert.ok(!/\b0M\b/.test(out), 'a zero reading is not a measurement');

  const box = views.detailBox(row, 120, null, null, NOW).lines.join('\n');
  assert.match(box, /hibernated/);
  assert.match(box, /ram\s+sleeping/);
});

test('hibernated: a zero reading on a live row is sleeping too, a normal row still shows M', () => {
  ui.setColor(false);
  const m = build([
    registryRow({ id: 'zero-1', rssKb: 0, pid: null }),
    registryRow({ id: 'live-1', rssKb: 655360 }),
  ]);
  const zero = m.rows.find((r) => r.paneId === 'zero-1');
  const live = m.rows.find((r) => r.paneId === 'live-1');
  assert.equal(board.rowCells(zero, false).ram.text, 'sleeping');
  assert.equal(board.rowCells(live, false).ram.text, '640M');
});

// ------------------------------------------------------------- capabilities

function fakeT3(providers) {
  const mod = {
    calls: 0,
    resolveBin: () => 't3',
    capabilities() {
      mod.calls += 1;
      return { drivers: providers };
    },
  };
  return mod;
}

const DRIVERS = [
  { driver: 'codex', models: [{ slug: 'gpt-a', name: 'GPT A', options: [] }] },
];

test('capabilities: a 30 s cache answers many reads with one child', () => {
  views.resetT3CapabilitiesCache();
  const mod = fakeT3(DRIVERS);
  const a = views.t3ProviderChoices({ t3: mod });
  const b = views.t3ProviderChoices({ t3: mod });
  assert.equal(mod.calls, 1, 'the second read is a cache hit');
  assert.deepEqual(a, b);
  assert.deepEqual(a, [{ provider: 'codex', models: [{ slug: 'gpt-a', name: 'GPT A', options: [] }] }]);

  // A forced read bypasses the cache; the drawer never does this in a frame.
  views.t3ProviderChoices({ t3: mod, force: true });
  assert.equal(mod.calls, 2);
  views.resetT3CapabilitiesCache();
});

test('capabilities: refreshT3Capabilities fills a stale list once', () => {
  views.resetT3CapabilitiesCache();
  const mod = fakeT3(DRIVERS);
  views.t3ProviderChoices({ t3: mod });
  assert.equal(mod.calls, 1);
  // Fresh cache: the close-time refresh is a no-op.
  views.refreshT3Capabilities({ t3: mod });
  assert.equal(mod.calls, 1);
  // Stale cache: the close-time refresh recomputes exactly once.
  views.refreshT3Capabilities({ t3: mod, force: true });
  assert.equal(mod.calls, 2);
  views.resetT3CapabilitiesCache();
});

// --------------------------------------------------------------- preflight

const T3_CONFIG = { defaultTool: 'claude', models: {}, taskKinds: {}, roles: {}, disabledModels: [] };

function t3State(over = {}) {
  return views.spawnState({
    task: 'x',
    kind: 'feature',
    tasks: [],
    config: T3_CONFIG,
    t3Available: true,
    t3Providers: DRIVERS,
    tool: 't3',
    ...over,
  });
}

test('preflight: an unavailable local t3 refuses the launch and creates no row', async () => {
  const st = t3State();
  const pre = await views.t3LaunchPreflight({ kind: 't3', placement: 'ovh' }, {
    t3: { isAvailable: async () => false, supported: async () => ({ ok: true, version: null }) },
  });
  assert.equal(pre.ok, false);
  assert.match(pre.text, /t3 is not available/);

  let spawned = 0;
  const r = await views.spawnLaunch(st, {
    preflight: () => pre,
    spawnHeadless: async () => { spawned += 1; return { id: 'w_t3' }; },
  });
  assert.equal(r.ok, false);
  assert.equal(spawned, 0, 'no runner call means no registry row');
  assert.equal(st.launched, null);
  assert.equal(st.status, pre.text);
});

test('preflight: an old t3 version is refused with the CLI wording', async () => {
  const pre = await views.t3LaunchPreflight({ kind: 't3', placement: 'ovh' }, {
    t3: {
      isAvailable: async () => true,
      supported: async () => ({ ok: false, version: '0.1.9', min: '0.1.12' }),
    },
  });
  assert.equal(pre.ok, false);
  assert.match(pre.text, /0\.1\.9 is older than the supported 0\.1\.12/);
});

test('preflight: a mac launch checks the link and the remote version', async () => {
  const offline = await views.t3LaunchPreflight({ kind: 't3', placement: 'mac' }, {
    t3: { supported: async () => ({ ok: true }) },
    t3remote: {
      settings: () => ({ sshHost: 'mac.tailnet' }),
      probeDetail: async () => ({ online: false, stderr: 'no route to host' }),
      preflight: async () => ({ ok: true }),
    },
  });
  assert.equal(offline.ok, false);
  assert.match(offline.text, /mac offline: no route to host/);

  const old = await views.t3LaunchPreflight({ kind: 't3', placement: 'mac' }, {
    t3: { supported: async () => ({ ok: false, version: '0.1.9', min: '0.1.12' }) },
    t3remote: {
      settings: () => ({ sshHost: 'mac.tailnet' }),
      probeDetail: async () => ({ online: true, stderr: '' }),
      preflight: async () => ({ ok: true, stdout: '0.1.9' }),
    },
  });
  assert.equal(old.ok, false);
  assert.match(old.text, /remote t3 0\.1\.9 is older/);
});

test('preflight: a passing check lets the launch through', async () => {
  const st = t3State();
  let seen = null;
  const r = await views.spawnLaunch(st, {
    preflight: () => ({ ok: true, text: '' }),
    spawnHeadless: async (opts) => {
      seen = opts;
      return { id: 'w_t3', pid: 9, command: 't3 thread start', logFile: '/tmp/w_t3.log', state: 'working' };
    },
  });
  assert.equal(r.ok, true);
  assert.equal(seen.kind, 't3');
  assert.equal(st.launched.id, 'w_t3');
});

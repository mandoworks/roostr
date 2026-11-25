'use strict';

// pkg-p3-t3-picker-surface
//
// t3 is its own picker entry. These cover the recommend payload, the spawn
// validation/persistence seam, and the TUI drawer provider field. Direct
// opencode, claude, kilo and agy behaviour stays as it was.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const bridge = require('../dashboard/src/registry-bridge');
const views = require('../src/board/views');

const CAPABILITIES = {
  drivers: [
    {
      driver: 'codex',
      models: [{ slug: 'gpt-a', name: 'GPT A', options: [{ id: 'reasoningEffort', values: ['low', 'high'] }] }],
    },
    {
      driver: 'claudeAgent',
      models: [{ slug: 'claude-a', name: 'Claude A', options: [{ id: 'effort', values: ['low', 'medium', 'high', 'xhigh'] }] }],
    },
    {
      driver: 'antigravity',
      models: [{ slug: 'gemini-high', name: 'Gemini High', options: [] }],
    },
  ],
};

const fakeT3 = {
  resolveBin: () => 't3',
  capabilities: () => CAPABILITIES,
};

const advisorPick = {
  kind: 'feature',
  recommendedTool: 'agy',
  recommendedModel: 'gemini-4-hydrogen-medium',
  recommendedEffort: 'medium',
  recommendedTier: 'balanced',
  rationale: 'balanced default',
  modelStats: {},
};

function deps(extra = {}) {
  return {
    t3Available: true,
    t3: fakeT3,
    advisor: { recommend: () => advisorPick },
    config: { defaultTool: 'claude', models: {}, taskKinds: {}, roles: {}, disabledModels: [] },
    ...extra,
  };
}

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('recommend payload', () => {
  it('excludes t3 and its provider menu when t3 is not available', () => {
    const rec = bridge.recommend('do it', 'feature', { t3Available: false, advisor: { recommend: () => advisorPick } });
    assert.equal(rec.ok, true);
    assert.deepEqual(rec.choices.tools, ['opencode', 'claude', 'kilo', 'agy']);
    assert.equal('t3Providers' in rec.choices, false);
    assert.equal('t3Provider' in rec.recommended, false);
  });

  it('offers t3 after the direct tools and publishes the provider menu', () => {
    const rec = bridge.recommend('do it', 'feature', deps());
    assert.deepEqual(rec.choices.tools, ['opencode', 'claude', 'kilo', 'agy', 't3']);
    assert.deepEqual(rec.choices.t3Providers, [
      { provider: 'codex', models: CAPABILITIES.drivers[0].models },
      { provider: 'claudeAgent', models: CAPABILITIES.drivers[1].models },
      { provider: 'antigravity', models: CAPABILITIES.drivers[2].models },
    ]);
  });

  it('defaults a selected t3 pick to the first provider, its first model and the mapped effort', () => {
    const rec = bridge.recommend('do it', 'feature', deps({ selectedTool: 't3' }));
    assert.equal(rec.recommended.tool, 't3');
    assert.equal(rec.recommended.t3Provider, 'codex');
    assert.equal(rec.recommended.model, 'gpt-a');
    assert.deepEqual(rec.recommended.t3Options, ['reasoningEffort=medium']);
  });

  it('uses the claudeAgent effort option and keeps antigravity option-free', () => {
    const claude = bridge.recommend('do it', 'feature', deps({
      selectedTool: 't3',
      t3: { capabilities: () => ({ drivers: [{ driver: 'claudeAgent', models: [{ slug: 'claude-a', name: 'Claude A', options: [] }] }] }) },
    }));
    assert.deepEqual(claude.recommended.t3Options, ['effort=medium']);

    const antigravity = bridge.recommend('do it', 'feature', deps({
      selectedTool: 't3',
      t3: { capabilities: () => ({ drivers: [{ driver: 'antigravity', models: [{ slug: 'gemini-high', name: 'Gemini High', options: [] }] }] }) },
    }));
    assert.deepEqual(antigravity.recommended.t3Options, []);
    assert.deepEqual(bridge.t3EffortOptions('antigravity', 'high'), []);
    assert.deepEqual(bridge.t3EffortOptions('unknown', 'high'), []);
  });

  it('does not add t3 defaults when the chosen tool is direct', () => {
    const rec = bridge.recommend('do it', 'feature', deps({ selectedTool: 'claude' }));
    assert.equal(rec.recommended.tool, 'claude');
    assert.equal('t3Provider' in rec.recommended, false);
  });

  it('probes availability from the binary and caches the answer', () => {
    const dir = tmpDir('roostr-t3-probe-');
    try {
      const bin = path.join(dir, 'fake-t3');
      fs.writeFileSync(bin, '#!/usr/bin/env node\nprocess.exit(0);\n');
      fs.chmodSync(bin, 0o755);
      bridge.resetT3AvailabilityCache();
      assert.equal(bridge.t3IsAvailable({ force: true, t3: { resolveBin: () => bin } }), true);
      assert.equal(bridge.t3IsAvailable({ t3: { resolveBin: () => path.join(dir, 'missing') } }), true);
      assert.equal(bridge.t3IsAvailable({ force: true, t3: { resolveBin: () => path.join(dir, 'missing') } }), false);
    } finally {
      bridge.resetT3AvailabilityCache();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('spawn validation and persistence', () => {
  it('requires t3Provider and model for a t3 spawn', async () => {
    const dir = tmpDir('roostr-t3-picker-');
    try {
      const noProvider = await bridge.spawnWorker(dir, { task: 'x', tool: 't3', model: 'gpt-a' }, {});
      assert.equal(noProvider.ok, false);
      assert.equal(noProvider.status, 400);
      assert.match(noProvider.error, /t3Provider is required/);

      const noModel = await bridge.spawnWorker(dir, { task: 'x', tool: 't3', t3Provider: 'codex' }, {});
      assert.equal(noModel.ok, false);
      assert.equal(noModel.status, 400);
      assert.match(noModel.error, /model is required/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects malformed t3Options', async () => {
    const dir = tmpDir('roostr-t3-picker-');
    try {
      const res = await bridge.spawnWorker(dir, {
        task: 'x', tool: 't3', t3Provider: 'codex', model: 'gpt-a', t3Options: ['not-an-option'],
      }, {});
      assert.equal(res.ok, false);
      assert.equal(res.status, 400);
      assert.match(res.error, /id=value/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes provider and options to the runner and keeps them on the row', async () => {
    const dir = tmpDir('roostr-t3-picker-');
    const calls = [];
    try {
      const res = await bridge.spawnWorker(dir, {
        task: 'x',
        tool: 't3',
        t3Provider: 'codex',
        model: 'gpt-a',
        t3Options: ['reasoningEffort=high'],
        effort: 'high',
      }, {
        governor: { canSpawn: () => ({ allowed: true }) },
        spawnHeadless: async (opts) => {
          calls.push(opts);
          return { id: 'w_t3', pid: 11, command: 't3 thread start', logFile: path.join(dir, 'logs', 'w_t3.log'), state: 'working' };
        },
      });
      assert.equal(res.ok, true);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].kind, 't3');
      assert.equal(calls[0].t3Provider, 'codex');
      assert.deepEqual(calls[0].t3Options, ['reasoningEffort=high']);
      assert.equal(res.worker.t3Provider, 'codex');
      assert.deepEqual(res.worker.t3Options, ['reasoningEffort=high']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists provider and options through the registry row builder', () => {
    const dir = tmpDir('roostr-t3-picker-');
    try {
      const reg = bridge.registerWorker(dir, {
        id: 'w_t3', kind: 't3', t3Provider: 'claudeAgent', t3Options: ['effort=low'],
      });
      assert.equal(reg.ok, true);
      const row = bridge.listWorkers(dir).find((w) => w.id === 'w_t3');
      assert.equal(row.t3Provider, 'claudeAgent');
      assert.deepEqual(row.t3Options, ['effort=low']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('TUI spawn drawer', () => {  const config = { defaultTool: 'claude', models: {}, taskKinds: {}, roles: {}, disabledModels: [] };

  function t3State(seed = {}) {
    return views.spawnState({
      task: 'x',
      kind: 'feature',
      tasks: [],
      config,
      t3Available: true,
      t3Providers: CAPABILITIES.drivers,
      tool: 't3',
      ...seed,
    });
  }

  it('inserts Provider between Tool and Model and drops it for direct tools', () => {
    const t3 = t3State();
    assert.deepEqual(views.spawnFields(t3), ['tool', 'provider', 'model', 'effort', 'host']);
    const direct = views.spawnState({ task: 'x', tasks: [], config, t3Available: true, t3Providers: CAPABILITIES.drivers, tool: 'claude' });
    assert.deepEqual(views.spawnFields(direct), ['tool', 'model', 'effort', 'host']);
    const lines = views.spawnLines(t3, 100).lines;
    const tool = lines.findIndex((l) => l.includes('tool'));
    const provider = lines.findIndex((l) => l.includes('provider'));
    const model = lines.findIndex((l) => l.includes('model'));
    assert.ok(tool >= 0 && provider > tool && model > provider);
  });

  it('defaults provider, model and options from the first provider and effort', () => {
    const st = t3State({ recommendation: { ...advisorPick, recommendedTool: 't3', recommendedEffort: 'high' } });
    assert.equal(st.t3Provider, 'codex');
    assert.equal(st.model, 'gpt-a');
    assert.deepEqual(st.t3Options, ['reasoningEffort=high']);
  });

  it('moves across the t3 fields and filters models by provider', () => {
    const st = t3State();
    assert.equal(views.spawnFieldLabel(st), 'tool');
    views.spawnKey(st, '\t');
    assert.equal(views.spawnFieldLabel(st), 'provider');
    views.spawnKey(st, ' ');
    assert.equal(st.t3Provider, 'claudeAgent');
    assert.equal(st.model, 'claude-a');
    assert.deepEqual(st.t3Options, [`effort=${st.effort}`]);
    const models = views.spawnValues(st, 'model');
    assert.deepEqual(models, ['claude-a']);
  });

  it('switches the field list and model menu when the tool changes', () => {
    const st = views.spawnState({ task: 'x', tasks: [], config, t3Available: true, t3Providers: CAPABILITIES.drivers, tool: 'claude' });
    assert.equal(st.model, '');
    views.spawnCycleValue(st, 1);
    // tool moves claude -> kilo, then agy, then t3.
    views.spawnCycleValue(st, 1);
    views.spawnCycleValue(st, 1);
    assert.equal(st.tool, 't3');
    assert.equal(views.spawnFieldLabel(st), 'tool');
    assert.equal(st.t3Provider, 'codex');
    assert.equal(st.model, 'gpt-a');
  });

  it('launches with provider and options for t3', async () => {
    const st = t3State({ recommendation: { ...advisorPick, recommendedTool: 't3', recommendedEffort: 'high' } });
    let seen = null;
    const r = await views.spawnLaunch(st, {
      spawnHeadless: async (opts) => {
        seen = opts;
        return { id: 'w_tui', pid: 9, command: 't3 thread start', logFile: '/tmp/w_tui.log', state: 'working' };
      },
    });
    assert.equal(r.ok, true);
    assert.equal(seen.kind, 't3');
    assert.equal(seen.t3Provider, 'codex');
    assert.equal(seen.model, 'gpt-a');
    assert.deepEqual(seen.t3Options, ['reasoningEffort=high']);
  });

  it('keeps direct launches unchanged', async () => {
    const st = views.spawnState({ task: 'x', tasks: [], config, t3Available: true, tool: 'agy', model: 'gemini-4-hydrogen-medium' });
    let seen = null;
    await views.spawnLaunch(st, {
      spawnHeadless: async (opts) => {
        seen = opts;
        return { id: 'w_direct', pid: 10, command: 'agy x', logFile: '/tmp/w_direct.log', state: 'working' };
      },
    });
    assert.equal(seen.kind, 'agy');
    assert.equal(seen.t3Provider, undefined);
    assert.equal(seen.t3Options, undefined);
  });

  it('does not offer t3 when it is unavailable', () => {
    const st = views.spawnState({ task: 'x', tasks: [], config, t3Available: false });
    assert.deepEqual(st.choices.tools, ['opencode', 'claude', 'kilo', 'agy']);
    assert.deepEqual(st.choices.t3Providers, []);
  });
});

describe('web spawn modal wiring', () => {
  it('has a provider control, t3 model filtering and provider/options in the POST body', () => {
    const app = fs.readFileSync(path.join(__dirname, '..', 'dashboard', 'public', 'control', 'app.js'), 'utf8');
    assert.match(app, /spawn-provider/);
    assert.match(app, /t3Providers/);
    assert.match(app, /payload\.t3Provider/);
    assert.match(app, /payload\.t3Options = spawnT3Options/);
    assert.match(app, /spawnFillModels/);
  });
});

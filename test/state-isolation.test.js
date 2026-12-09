'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const config = require('../src/config');
const evidence = require('../src/evidence');
const ledger = require('../src/ledger');
const registry = require('../src/registry');
const runner = require('../src/runner');

const ENV_KEYS = [
  'HOME',
  'ROOSTR_STATE_DIR',
  'CREW_BOARD_STATE_DIR',
  'ROOSTR_LEDGER',
  'CREW_BOARD_LEDGER',
  'ROOSTR_CONFIG',
  'CREW_BOARD_CONFIG',
  'ROOSTR_REGISTRY',
  'CREW_BOARD_REGISTRY',
  'ROOSTR_SUMMARY',
  'CREW_BOARD_SUMMARY',
];

function withEnv(overrides, fn) {
  const saved = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  for (const [key, val] of Object.entries(overrides)) {
    if (val === undefined || val === null) delete process.env[key];
    else process.env[key] = val;
  }
  try {
    return fn();
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

test('state isolation: ledgerPath follows state dir and specific override rules', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-iso-ledger-'));
  const fakeHome = path.join(root, 'home');
  const roostrState = path.join(root, 'roostr-state');
  const legacyState = path.join(root, 'legacy-state');
  const explicitRoostr = path.join(root, 'custom-roostr.jsonl');
  const explicitLegacy = path.join(root, 'custom-legacy.jsonl');

  try {
    withEnv({ HOME: fakeHome, ROOSTR_STATE_DIR: roostrState }, () => {
      assert.equal(ledger.ledgerPath(), path.join(roostrState, 'orchestration.jsonl'));
      assert.equal(path.dirname(ledger.ledgerPath()), path.dirname(registry.registryFile()));
    });

    withEnv({ HOME: fakeHome, CREW_BOARD_STATE_DIR: legacyState }, () => {
      assert.equal(ledger.ledgerPath(), path.join(legacyState, 'orchestration.jsonl'));
      assert.equal(path.dirname(ledger.ledgerPath()), path.dirname(registry.registryFile()));
    });

    withEnv({ HOME: fakeHome, ROOSTR_STATE_DIR: roostrState, CREW_BOARD_STATE_DIR: legacyState }, () => {
      assert.equal(ledger.ledgerPath(), path.join(roostrState, 'orchestration.jsonl'));
    });

    withEnv({ HOME: fakeHome, ROOSTR_STATE_DIR: roostrState, ROOSTR_LEDGER: explicitRoostr }, () => {
      assert.equal(ledger.ledgerPath(), explicitRoostr);
    });

    withEnv({ HOME: fakeHome, ROOSTR_STATE_DIR: roostrState, CREW_BOARD_LEDGER: explicitLegacy }, () => {
      assert.equal(ledger.ledgerPath(), explicitLegacy);
    });

    withEnv({
      HOME: fakeHome,
      ROOSTR_STATE_DIR: roostrState,
      ROOSTR_LEDGER: explicitRoostr,
      CREW_BOARD_LEDGER: explicitLegacy,
    }, () => {
      assert.equal(ledger.ledgerPath(), explicitRoostr);
    });

    withEnv({ HOME: fakeHome }, () => {
      assert.equal(ledger.ledgerPath(), path.join(fakeHome, '.roostr', 'orchestration.jsonl'));
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('state isolation: configPath follows state dir and specific override rules', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-iso-config-'));
  const fakeHome = path.join(root, 'home');
  const roostrState = path.join(root, 'roostr-state');
  const legacyState = path.join(root, 'legacy-state');
  const explicitRoostr = path.join(root, 'custom-roostr.json');
  const explicitLegacy = path.join(root, 'custom-legacy.json');

  try {
    withEnv({ HOME: fakeHome, ROOSTR_STATE_DIR: roostrState }, () => {
      assert.equal(config.configPath(), path.join(roostrState, 'config.json'));
      assert.equal(path.dirname(config.configPath()), path.dirname(registry.registryFile()));
    });

    withEnv({ HOME: fakeHome, CREW_BOARD_STATE_DIR: legacyState }, () => {
      assert.equal(config.configPath(), path.join(legacyState, 'config.json'));
      assert.equal(path.dirname(config.configPath()), path.dirname(registry.registryFile()));
    });

    withEnv({ HOME: fakeHome, ROOSTR_STATE_DIR: roostrState, CREW_BOARD_STATE_DIR: legacyState }, () => {
      assert.equal(config.configPath(), path.join(roostrState, 'config.json'));
    });

    withEnv({ HOME: fakeHome, ROOSTR_STATE_DIR: roostrState, ROOSTR_CONFIG: explicitRoostr }, () => {
      assert.equal(config.configPath(), explicitRoostr);
    });

    withEnv({ HOME: fakeHome, ROOSTR_STATE_DIR: roostrState, CREW_BOARD_CONFIG: explicitLegacy }, () => {
      assert.equal(config.configPath(), explicitLegacy);
    });

    withEnv({
      HOME: fakeHome,
      ROOSTR_STATE_DIR: roostrState,
      ROOSTR_CONFIG: explicitRoostr,
      CREW_BOARD_CONFIG: explicitLegacy,
    }, () => {
      assert.equal(config.configPath(), explicitRoostr);
    });

    withEnv({ HOME: fakeHome }, () => {
      assert.equal(config.configPath(), path.join(fakeHome, '.roostr', 'config.json'));
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('state isolation: only ROOSTR_STATE_DIR keeps ledger, runner, config and evidence out of HOME/.roostr', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-iso-e2e-'));
  const fakeHome = path.join(root, 'home');
  const stateDir = path.join(root, 'state');
  const missingSummary = path.join(root, 'missing-summary.json');
  fs.mkdirSync(fakeHome, { recursive: true });

  try {
    evidence.clearSummaryCache();
    withEnv({ HOME: fakeHome, ROOSTR_STATE_DIR: stateDir }, () => {
      const now = Date.now();
      const isoLedger = path.join(stateDir, 'orchestration.jsonl');
      const isoConfig = path.join(stateDir, 'config.json');

      const cfg = config.defaultConfig();
      cfg.headName = 'shogun';
      config.saveConfig(cfg);
      assert.equal(fs.existsSync(isoConfig), true);
      assert.equal(fs.existsSync(path.join(fakeHome, '.roostr', 'config.json')), false);
      assert.equal(config.loadConfig().config.headName, 'shogun');

      ledger.append({
        at: new Date(now - 2000).toISOString(),
        event: 'spawn',
        runId: 'run-iso-1',
        kind: 'feature',
        tool: 'claude',
        model: 'm1',
        effort: 'medium',
      });
      const worker = {
        runId: 'run-iso-1',
        state: 'done',
        exitCode: 0,
        startedAt: new Date(now - 2000).toISOString(),
      };
      const recorded = runner.recordExitOutcome(worker, { now });
      assert.equal(recorded, true);
      assert.equal(fs.existsSync(isoLedger), true);
      assert.equal(fs.existsSync(path.join(fakeHome, '.roostr', 'orchestration.jsonl')), false);

      const entries = ledger.readEntries();
      assert.equal(entries.length, 2);
      assert.equal(entries[1].event, 'outcome');
      assert.equal(entries[1].stage, 'exit');

      const summary = evidence.loadCachedSummary({ summaryPath: missingSummary, now });
      assert.ok(summary);
      assert.equal(summary.total_runs, 1);
      assert.equal(summary.first_try_pass_rate, 100);
    });
  } finally {
    evidence.clearSummaryCache();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const caps = require('../src/tools/capabilities');
const runner = require('../src/runner');

test('CAPABILITIES: defines all 5 CLIs plus t3 and custom with expected fields', () => {
  assert.deepEqual(caps.supportedTools(), ['agy', 'claude', 'opencode', 'kilo', 'codex', 't3', 'custom']);

  assert.deepEqual(caps.getCapability('agy'), {
    modelFlag: '--model',
    effortFlag: '--effort',
    effortValues: ['low', 'medium', 'high'],
    resumeFlag: '--conversation',
    reportsCost: false,
    reportsTokens: false,
    readDetection: 'log',
  });

  assert.deepEqual(caps.getCapability('claude'), {
    modelFlag: '--model',
    effortFlag: '--effort',
    effortValues: ['low', 'medium', 'high', 'max'],
    resumeFlag: '--resume',
    reportsCost: true,
    reportsTokens: true,
    readDetection: 'json-events',
  });

  assert.deepEqual(caps.getCapability('opencode'), {
    modelFlag: '--model',
    effortFlag: null,
    effortValues: [],
    resumeFlag: '--session',
    reportsCost: false,
    reportsTokens: false,
    readDetection: 'log',
  });

  assert.deepEqual(caps.getCapability('kilo'), {
    modelFlag: '--model',
    effortFlag: null,
    effortValues: [],
    resumeFlag: '--session',
    reportsCost: false,
    reportsTokens: false,
    readDetection: 'log',
  });

  assert.deepEqual(caps.getCapability('codex'), {
    modelFlag: '--model',
    effortFlag: '-c',
    effortFormat: 'model_reasoning_effort=%s',
    effortValues: ['low', 'medium', 'high', 'xhigh'],
    resumeSubcommand: 'resume',
    reportsCost: false,
    reportsTokens: true,
    readDetection: 'json-events',
  });

  assert.equal(caps.getCapability('t3').effortFlag, null);
  assert.equal(caps.getCapability('custom').effortFlag, null);
  assert.equal(caps.getCapability('unknown-cli'), null);
  assert.equal(caps.getCapability('toString'), null);
});

test('supportsEffort: checks tool and effort value support across CLIs', () => {
  assert.equal(caps.supportsEffort('agy'), true);
  assert.equal(caps.supportsEffort('agy', 'low'), true);
  assert.equal(caps.supportsEffort('agy', 'high'), true);
  assert.equal(caps.supportsEffort('agy', 'max'), false);
  assert.equal(caps.supportsEffort('agy', 'xhigh'), false);

  assert.equal(caps.supportsEffort('claude'), true);
  assert.equal(caps.supportsEffort('claude', 'max'), true);
  assert.equal(caps.supportsEffort('claude', 'xhigh'), false);

  assert.equal(caps.supportsEffort('codex'), true);
  assert.equal(caps.supportsEffort('codex', 'xhigh'), true);
  assert.equal(caps.supportsEffort('codex', 'max'), false);

  assert.equal(caps.supportsEffort('opencode'), false);
  assert.equal(caps.supportsEffort('opencode', 'high'), false);
  assert.equal(caps.supportsEffort('kilo'), false);
  assert.equal(caps.supportsEffort('kilo', 'medium'), false);
  assert.equal(caps.supportsEffort('t3'), false);
  assert.equal(caps.supportsEffort('custom'), false);
  assert.equal(caps.supportsEffort('unknown', 'high'), false);
});

test('effectiveEffort: normalizes, maps, clamps, or returns null when unsupported', () => {
  assert.equal(caps.effectiveEffort('opencode', 'high'), null);
  assert.equal(caps.effectiveEffort('kilo', 'medium'), null);
  assert.equal(caps.effectiveEffort('t3', 'high'), null);
  assert.equal(caps.effectiveEffort('custom', 'low'), null);

  assert.equal(caps.effectiveEffort('agy', 'HIGH'), 'high');
  assert.equal(caps.effectiveEffort('agy', 'max'), 'high');
  assert.equal(caps.effectiveEffort('agy', 'xhigh'), 'high');

  assert.equal(caps.effectiveEffort('claude', 'max'), 'max');
  assert.equal(caps.effectiveEffort('claude', 'xhigh'), 'max');

  assert.equal(caps.effectiveEffort('codex', 'xhigh'), 'xhigh');
  assert.equal(caps.effectiveEffort('codex', 'max'), 'xhigh');
  assert.equal(caps.effectiveEffort('codex', 'medium'), 'medium');

  assert.equal(caps.effectiveEffort('codex', 'bogus'), null);
  assert.equal(caps.effectiveEffort('codex', null), null);
  assert.equal(caps.effectiveEffort('codex', ''), null);
});

test('buildRunnerCommand(codex): builds exec and resume commands with model and effort', () => {
  assert.deepEqual(
    runner.buildRunnerCommand('codex', { task: 'fix bug' }),
    { bin: 'codex', args: ['exec', 'fix bug', '--json'] },
  );

  assert.deepEqual(
    runner.buildRunnerCommand('codex', {
      task: 'continue',
      session: 'thr_123',
      model: 'gpt-5-codex',
      effort: 'xhigh',
    }),
    {
      bin: 'codex',
      args: ['exec', 'resume', 'thr_123', 'continue', '--json', '--model', 'gpt-5-codex', '-c', 'model_reasoning_effort=xhigh'],
    },
  );

  assert.deepEqual(
    runner.buildRunnerCommand('codex', {
      task: 'mapped',
      model: 'gpt-5',
      effort: 'max',
    }),
    {
      bin: 'codex',
      args: ['exec', 'mapped', '--json', '--model', 'gpt-5', '-c', 'model_reasoning_effort=xhigh'],
    },
  );

  assert.deepEqual(
    runner.buildRunnerCommand('codex', {
      task: 'ignored bogus effort',
      effort: 'turbo',
    }),
    {
      bin: 'codex',
      args: ['exec', 'ignored bogus effort', '--json'],
    },
  );
});

test('probeTool: detects available and unavailable CLIs via mocked execFile', async () => {
  const calls = [];
  const okExec = (bin, args, opts, cb) => {
    calls.push({ bin, args, opts });
    cb(null, 'codex-cli 0.21.0\n', '');
  };
  const ok = await caps.probeTool('codex', { execFile: okExec, timeoutMs: 1500 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bin, 'codex');
  assert.deepEqual(calls[0].args, ['--version']);
  assert.equal(calls[0].opts.timeout, 1500);
  assert.equal(ok.tool, 'codex');
  assert.equal(ok.available, true);
  assert.equal(ok.version, 'codex-cli 0.21.0');
  assert.equal(ok.capability.effortFlag, '-c');

  const missingExec = (bin, args, opts, cb) => {
    const err = new Error('spawn claude ENOENT');
    err.code = 'ENOENT';
    cb(err, '', '');
  };
  const missing = await caps.probeTool('claude', { execFile: missingExec });
  assert.equal(missing.tool, 'claude');
  assert.equal(missing.available, false);
  assert.equal(missing.version, null);
  assert.match(missing.error, /ENOENT/);

  const custom = await caps.probeTool('custom');
  assert.equal(custom.available, false);
  assert.match(custom.error, /no fixed binary/);

  const unknown = await caps.probeTool('nope');
  assert.equal(unknown.available, false);
  assert.equal(unknown.capability, null);
  assert.equal(unknown.error, 'unknown tool');
});

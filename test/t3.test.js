'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const t3 = require('../src/t3');
const runner = require('../src/runner');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tempDir(prefix = 'roostr-t3-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function io() {
  let out = '';
  let err = '';
  return {
    stdout: { write: (s) => { out += s; } },
    stderr: { write: (s) => { err += s; } },
    get out() { return out; },
    get err() { return err; },
  };
}

test('isAvailable: probe answers, negative cache and reset', async () => {
  t3.resetAvailabilityCache();
  assert.equal(await t3.isAvailable({ probe: async () => true }), true);
  // The true answer is cached, so a now failing probe does not flip it.
  assert.equal(await t3.isAvailable({ probe: async () => false }), true);
  t3.resetAvailabilityCache();
  assert.equal(await t3.isAvailable({ probe: async () => false }), false);
  t3.resetAvailabilityCache();
  assert.equal(await t3.isAvailable({ binPath: path.join(os.tmpdir(), 'no-such-t3-binary-x') }), false);
});

test('capabilities: reads a fixture manifest into drivers/models/options', () => {
  const dir = tempDir();
  try {
    const file = path.join(dir, 'model-manifest.json');
    fs.writeFileSync(file, `${JSON.stringify({
      manifest: {
        providers: {
          codex: { profiles: {}, models: [{ slug: 'gpt-x', name: 'GPT X' }] },
          claudeAgent: {
            profiles: {
              'opus-x': {
                capabilities: {
                  optionDescriptors: [
                    { id: 'effort', options: [{ id: 'low' }, { id: 'high' }] },
                    { id: 'fastMode', options: [{ id: 'on' }] },
                    { id: 'verbose', type: 'boolean' },
                  ],
                },
              },
            },
            models: [{ slug: 'claude-opus-x', name: 'Claude Opus X', profile: 'opus-x' }],
          },
        },
      },
    }, null, 2)}\n`);
    assert.deepEqual(t3.capabilities({ manifestPath: file, opencodeBinPath: '/nonexistent/opencode' }), {
      drivers: [
        { driver: 'codex', models: [{ slug: 'gpt-x', name: 'GPT X', options: [] }] },
        {
          driver: 'claudeAgent',
          models: [{
            slug: 'claude-opus-x',
            name: 'Claude Opus X',
            options: [{ id: 'effort', values: ['low', 'high'] }, { id: 'fastMode', values: ['on'] }, { id: 'verbose', values: ['true', 'false'] }],
          }],
        },
      ],
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('capabilities: missing and partial manifests never throw', () => {
  assert.deepEqual(t3.capabilities({ manifestPath: path.join(os.tmpdir(), 'missing-manifest.json'), opencodeBinPath: '/nonexistent/opencode' }), { drivers: [] });
  const dir = tempDir();
  try {
    const file = path.join(dir, 'model-manifest.json');
    fs.writeFileSync(file, '{"manifest":{"providers":{"a":{"models":[{"name":"no slug"}]},"b":null}}}');
    assert.deepEqual(t3.capabilities({ manifestPath: file, opencodeBinPath: '/nonexistent/opencode' }), { drivers: [{ driver: 'a', models: [] }] });
    fs.writeFileSync(file, 'not json at all');
    assert.deepEqual(t3.capabilities({ manifestPath: file, opencodeBinPath: '/nonexistent/opencode' }), { drivers: [] });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildStartArgs: provider, model, repeated options and --wait --json', () => {
  const dir = tempDir();
  try {
    const args = t3.buildStartArgs({
      cwd: dir,
      task: 'do the thing',
      provider: 'claude',
      model: 'claude-opus-x',
      option: ['effort=high', 'fastMode=on'],
      json: true,
    });
    assert.deepEqual(args, [
      'thread', 'start', dir, 'do the thing',
      '--provider', 'claude',
      '--model', 'claude-opus-x',
      '--option', 'effort=high',
      '--option', 'fastMode=on',
      '--wait', '--json',
    ]);
    assert.deepEqual(t3.buildStartArgs({ task: 't' }).slice(-1), ['--wait']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildStartArgs: no --worktree inside an existing worktree', () => {
  const root = tempDir();
  const plain = path.join(root, 'plain');
  const linked = path.join(root, 'linked');
  fs.mkdirSync(plain);
  fs.mkdirSync(linked);
  fs.writeFileSync(path.join(linked, '.git'), 'gitdir: /somewhere/.git/worktrees/linked\n');
  try {
    const linkedArgs = t3.buildStartArgs({ cwd: linked, task: 't', worktree: 'main', branch: 'b' });
    assert.equal(linkedArgs.includes('--worktree'), false);
    assert.equal(linkedArgs.includes('--branch'), false);

    const plainArgs = t3.buildStartArgs({ cwd: plain, task: 't', worktree: 'main', branch: 'b' });
    assert.ok(plainArgs.includes('--worktree'));
    assert.equal(plainArgs[plainArgs.indexOf('--worktree') + 1], 'main');
    assert.equal(plainArgs[plainArgs.indexOf('--branch') + 1], 'b');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('parseThreadResult: last object in messy output, null when nothing parses', () => {
  const messy = [
    'starting thread...',
    '{"noise":true}',
    'warning: {not json}',
    '{"threadId":"th-1","status":"done","usage":{"promptTokens":10,"completionTokens":5,"totalTokens":15},"costUsd":0.02}',
    'trailing line',
  ].join('\n');
  assert.deepEqual(t3.parseThreadResult(messy), {
    threadId: 'th-1',
    status: 'done',
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
    costUsd: 0.02,
  });
  assert.deepEqual(t3.parseThreadResult('say {"a":"}"} and {"usage":{"prompt_tokens":3}}'), {
    threadId: null,
    status: null,
    usage: { promptTokens: 3, completionTokens: null, totalTokens: null },
    costUsd: null,
  });
  assert.equal(t3.parseThreadResult('nothing here'), null);
  assert.equal(t3.parseThreadResult(''), null);
});

test('runner: KINDS includes t3 and builds the full argv', () => {
  assert.ok(runner.KINDS.includes('t3'));
  const prev = process.env.T3_BIN_PATH;
  process.env.T3_BIN_PATH = '/opt/t3';
  const dir = tempDir();
  try {
    const built = runner.buildRunnerCommand('t3', {
      cwd: dir,
      task: 't',
      id: 't3-run-1',
      model: 'claude-opus-x',
      t3Provider: 'claude',
      t3Options: ['effort=high'],
    });
    assert.equal(built.bin, '/opt/t3');
    assert.deepEqual(built.args, [
      'thread', 'start', dir, 't',
      '--title', 't3-run-1',
      '--provider', 'claude',
      '--model', 'claude-opus-x',
      '--option', 'effort=high',
      '--wait', '--json',
    ]);
  } finally {
    if (prev === undefined) delete process.env.T3_BIN_PATH;
    else process.env.T3_BIN_PATH = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runner main: preflight fails cleanly when t3 is unavailable', async () => {
  t3.resetAvailabilityCache();
  const streams = io();
  const code = await runner.main([
    '--kind', 't3', '--task', 't', '--t3-provider', 'p', '--t3-option', 'effort=high',
  ], { ...streams, probe: async () => false });
  assert.equal(code, 2);
  assert.match(streams.err, /t3 is not available \(install T3 Code or set T3_BIN_PATH\)/);
  assert.equal(streams.out, '');
});

test('runner main: t3 needs a provider, options are optional', async () => {
  const streams = io();
  const noProvider = await runner.main(['--kind', 't3', '--task', 't'], streams);
  assert.equal(noProvider, 2);
  assert.match(streams.err, /--t3-provider is required/);

  const streams2 = io();
  const ok = await runner.main(['--kind', 't3', '--task', 't', '--t3-provider', 'p', '--json'], { ...streams2, probe: async () => false });
  assert.equal(ok, 2);
  assert.match(streams2.err, /t3 is not available/);
});

test('buildSendArgs: a resume is a send on the stored thread', () => {
  assert.deepEqual(t3.buildSendArgs('mcp:abc', 'decision', { json: true }), [
    'thread', 'send', 'mcp:abc', 'decision', '--wait', '--json',
  ]);
  assert.deepEqual(t3.buildSendArgs('mcp:abc', 'x', { option: ['effort=low'] }), [
    'thread', 'send', 'mcp:abc', 'x', '--option', 'effort=low', '--wait',
  ]);
});

test('runner: a stored session builds thread send, not a new thread', () => {
  const built = runner.buildRunnerCommand('t3', {
    cwd: '/tmp', task: 'decision', id: 'w', session: 'mcp:abc', t3Provider: 'claude',
  });
  assert.deepEqual(built.args.slice(0, 5), ['thread', 'send', 'mcp:abc', 'decision', '--wait']);
});

test('runner spawn: registry captures provider, model and options', async () => {
  const root = tempDir('roostr-t3-spawn-');
  const state = path.join(root, 'state');
  const bin = path.join(root, 'fake-t3');
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(bin, "#!/usr/bin/env node\nprocess.stdout.write(process.argv.slice(2).join(' ') + '\\n');setInterval(function () {}, 1000);\n");
  fs.chmodSync(bin, 0o755);
  const prevState = process.env.ROOSTR_STATE_DIR;
  const prevBin = process.env.T3_BIN_PATH;
  process.env.ROOSTR_STATE_DIR = state;
  process.env.T3_BIN_PATH = bin;
  let pid = null;
  try {
    const r = await runner.spawnHeadless({
      kind: 't3', cwd: root, task: 'do it', t3Provider: 'claude',
      model: 'claude-opus-x', t3Options: ['effort=high'], placement: 'ovh', id: 't3-run-1',
    });
    assert.equal(r.error, undefined, r.error);
    pid = r.pid;
    const reg = JSON.parse(fs.readFileSync(path.join(state, 'registry.json'), 'utf8'));
    const entry = reg.workers.find((w) => w.id === 't3-run-1');
    assert.equal(entry.kind, 't3');
    assert.equal(entry.t3Provider, 'claude');
    assert.equal(entry.model, 'claude-opus-x');
    assert.deepEqual(entry.t3Options, ['effort=high']);

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !/thread start/.test(fs.readFileSync(r.logFile, 'utf8'))) {
      await delay(50);
    }
    const logged = fs.readFileSync(r.logFile, 'utf8');
    assert.match(logged, /thread start/);
    assert.match(logged, /--provider claude/);
    assert.match(logged, /--option effort=high/);
    assert.match(logged, /--wait --json/);
  } finally {
    if (pid) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
    if (prevState === undefined) delete process.env.ROOSTR_STATE_DIR;
    else process.env.ROOSTR_STATE_DIR = prevState;
    if (prevBin === undefined) delete process.env.T3_BIN_PATH;
    else process.env.T3_BIN_PATH = prevBin;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('t3 capabilities CLI: text points at Settings > Providers, json is structured', async () => {
  t3.resetAvailabilityCache();
  const dir = tempDir();
  try {
    const file = path.join(dir, 'model-manifest.json');
    fs.writeFileSync(file, JSON.stringify({
      manifest: { providers: { claude: { profiles: {}, models: [{ slug: 'm', name: 'M' }] } } },
    }));
    const streams = io();
    assert.equal(await t3.main(['capabilities'], { ...streams, probe: async () => true, manifestPath: file, opencodeBinPath: '/nonexistent/opencode' }), 0);
    assert.match(streams.out, /Settings > Providers/);
    assert.match(streams.out, /disabled for project/);
    assert.match(streams.out, /claude/);
    assert.match(streams.out, /m {2}M/);

    const streams2 = io();
    t3.resetAvailabilityCache();
    assert.equal(await t3.main(['capabilities', '--json'], { ...streams2, probe: async () => false, manifestPath: file, opencodeBinPath: '/nonexistent/opencode' }), 0);
    const doc = JSON.parse(streams2.out);
    assert.equal(doc.available, false);
    assert.equal(doc.drivers[0].driver, 'claude');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runner logs --json exposes the log path', async () => {
  const root = tempDir('roostr-t3-logs-');
  const prev = process.env.ROOSTR_STATE_DIR;
  process.env.ROOSTR_STATE_DIR = root;
  try {
    fs.mkdirSync(path.join(root, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'logs', 'r1.log'), 'hello\n');
    const streams = io();
    assert.equal(await runner.main(['logs', 'r1', '--json'], streams), 0);
    assert.equal(JSON.parse(streams.out).logFile, path.join(root, 'logs', 'r1.log'));
  } finally {
    if (prev === undefined) delete process.env.ROOSTR_STATE_DIR;
    else process.env.ROOSTR_STATE_DIR = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('refresh: a t3 thread status drives the worker state, not the pid', async () => {
  const root = tempDir('roostr-t3-refresh-');
  const state = path.join(root, 'state');
  const bin = path.join(root, 'fake-t3');
  fs.mkdirSync(state, { recursive: true });
  fs.writeFileSync(bin, `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === 'thread' && a[1] === 'show') {
  process.stdout.write(JSON.stringify({ thread: { threadId: a[2], status: 'waiting', blockedOnThreadWait: true, pendingRequestCount: 1, link: 'https://example/thread' } }));
  process.exit(0);
}
process.exit(0);
`);
  fs.chmodSync(bin, 0o755);
  fs.writeFileSync(path.join(state, 'registry.json'), JSON.stringify({
    host: 'ovh',
    workers: [{ id: 't3-wait', kind: 't3', mode: 'headless', state: 'working', pid: 999999, session: 'mcp:abc', host: 'ovh' }],
  }));
  const prevState = process.env.ROOSTR_STATE_DIR;
  const prevBin = process.env.T3_BIN_PATH;
  process.env.ROOSTR_STATE_DIR = state;
  process.env.T3_BIN_PATH = bin;
  try {
    const r = await runner.refreshHeadless({ processTable: async () => new Map() });
    assert.equal(r.workers[0].state, 'waiting-approval');
    const reg = JSON.parse(fs.readFileSync(path.join(state, 'registry.json'), 'utf8'));
    assert.equal(reg.workers[0].state, 'waiting-approval');
    assert.equal(reg.workers[0].threadLink, 'https://example/thread');
  } finally {
    if (prevState === undefined) delete process.env.ROOSTR_STATE_DIR;
    else process.env.ROOSTR_STATE_DIR = prevState;
    if (prevBin === undefined) delete process.env.T3_BIN_PATH;
    else process.env.T3_BIN_PATH = prevBin;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('supported: compares the installed version to the tested minimum', async () => {
  assert.equal(t3.compareVersions('0.1.9', '0.1.12'), -1);
  assert.equal(t3.compareVersions('0.1.12', '0.1.12'), 0);
  assert.equal(t3.compareVersions('0.2.0', '0.1.12'), 1);
  assert.deepEqual(await t3.supported({ t3Version: '0.1.9' }), { ok: false, version: '0.1.9', min: '0.1.12' });
  assert.equal((await t3.supported({ t3Version: 'v0.2.1' })).ok, true);
  assert.deepEqual(await t3.supported({ t3Version: '' }), { ok: true, version: null, min: '0.1.12' });
});

test('runner main: an old t3 is refused with an upgrade note', async () => {
  t3.resetAvailabilityCache();
  const streams = io();
  const code = await runner.main(['--kind', 't3', '--task', 't', '--t3-provider', 'p'], {
    ...streams, probe: async () => true, t3Version: '0.1.9',
  });
  assert.equal(code, 2);
  assert.match(streams.err, /older than the supported 0\.1\.12; run t3 update/);
});

test('capabilities: the opencode driver is prepended from the local model list', () => {
  const dir = tempDir();
  try {
    const bin = path.join(dir, 'opencode');
    fs.writeFileSync(bin, '#!/bin/sh\nprintf "explabs/a:free\\nopenai/b\\n"');
    fs.chmodSync(bin, 0o755);
    const caps = t3.capabilities({ manifestPath: path.join(dir, 'none.json'), opencodeBinPath: bin });
    assert.equal(caps.drivers[0].driver, 'opencode');
    assert.deepEqual(caps.drivers[0].models.map((m) => m.slug), ['explabs/a:free', 'openai/b']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const runner = require('../src/runner');

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readFileSafe(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function workersOf(file) {
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  return Array.isArray(doc) ? doc : doc.workers;
}

test('buildRunnerCommand: every kind, with and without resume flags', () => {
  assert.deepEqual(
    runner.buildRunnerCommand('opencode', { task: 'do it' }),
    { bin: 'opencode', args: ['run', 'do it'] },
  );
  assert.deepEqual(
    runner.buildRunnerCommand('opencode', { task: 'do it', session: 'ses_1', model: 'm1' }),
    { bin: 'opencode', args: ['run', 'do it', '--session', 'ses_1', '--model', 'm1'] },
  );
  assert.deepEqual(
    runner.buildRunnerCommand('kilo', { task: 't', session: 's', model: 'm' }),
    { bin: 'kilo', args: ['run', 't', '--session', 's', '--model', 'm'] },
  );
  const claudeBase = [
    '-p', 't', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits',
    '--allowedTools', runner.CLAUDE_ALLOWED_TOOLS.join(','),
    '--disallowedTools', runner.CLAUDE_DISALLOWED_TOOLS.join(','),
  ];
  assert.deepEqual(
    runner.buildRunnerCommand('claude', { task: 't' }),
    { bin: 'claude', args: claudeBase },
  );
  assert.deepEqual(
    runner.buildRunnerCommand('claude', { task: 't', session: 's', model: 'm', effort: 'high' }),
    { bin: 'claude', args: [...claudeBase, '--resume', 's', '--model', 'm', '--effort', 'high'] },
  );
  assert.deepEqual(
    runner.buildRunnerCommand('agy', { task: 't' }),
    { bin: 'agy', args: ['--print', 't', '--mode', 'auto', '--dangerously-skip-permissions'] },
  );
  assert.deepEqual(
    runner.buildRunnerCommand('agy', { task: 't', session: 'c', model: 'm', effort: 'low' }),
    { bin: 'agy', args: ['--print', 't', '--mode', 'auto', '--dangerously-skip-permissions', '--conversation', 'c', '--model', 'm', '--effort', 'low'] },
  );
  assert.deepEqual(
    runner.buildRunnerCommand('codex', { task: 't' }),
    { bin: 'codex', args: ['exec', 't', '--json'] },
  );
  assert.deepEqual(
    runner.buildRunnerCommand('codex', { task: 't', session: 's', model: 'm', effort: 'xhigh' }),
    { bin: 'codex', args: ['exec', 'resume', 's', 't', '--json', '--model', 'm', '-c', 'model_reasoning_effort=xhigh'] },
  );
  assert.deepEqual(
    runner.buildRunnerCommand('custom', { bin: 'node', args: ['-e', 'x'], task: 'ignored' }),
    { bin: 'node', args: ['-e', 'x'] },
  );
  assert.deepEqual(
    runner.buildRunnerCommand('custom', { bin: 'node' }),
    { bin: 'node', args: [] },
  );
  assert.throws(() => runner.buildRunnerCommand('nope', {}), /unknown kind/);
});

test('samplePidRssKb: reads VmRSS on linux, null when the pid is gone', async () => {
  assert.equal(runner.parseVmRss('Name:\tnode\nVmRSS:\t  12345 kB\nState:\tS\n'), 12345);
  assert.equal(runner.parseVmRss('Name:\tnode\nState:\tS\n'), null);

  const live = () => 'Name:\tnode\nVmRSS:\t  4096 kB\n';
  assert.equal(await runner.samplePidRssKb(1234, { platform: 'linux', readFileSync: live, processTable: async () => new Map() }), 4096);

  const enoent = () => {
    const e = new Error('no such file');
    e.code = 'ENOENT';
    throw e;
  };
  assert.equal(await runner.samplePidRssKb(1234, { platform: 'linux', readFileSync: enoent, processTable: async () => new Map() }), null);
  assert.equal(await runner.samplePidRssKb(0, { readFileSync: live }), null);
  assert.equal(await runner.samplePidRssKb('not-a-pid', { readFileSync: live }), null);
});

test('samplePidRssKb: falls back to the process table tree sum', async () => {
  const table = new Map([
    [10, { ppid: 1, rss: 100 }],
    [11, { ppid: 10, rss: 50 }],
    [12, { ppid: 11, rss: 25 }],
    [13, { ppid: 10, rss: 5 }],
  ]);
  assert.equal(await runner.samplePidRssKb(10, { platform: 'darwin', processTable: async () => table }), 180);
  assert.equal(await runner.samplePidRssKb(999, { platform: 'darwin', processTable: async () => table }), null);
});

test('spawnHeadless: mac placement without a reason is refused', async () => {
  const r = await runner.spawnHeadless({ kind: 'custom', bin: 'node', args: ['-e', ''], placement: 'mac' });
  assert.equal(r.error, 'mac placement requires placementReason');
  assert.equal(r.id, undefined);

  const bad = await runner.spawnHeadless({ kind: 'custom', bin: 'node', args: [], placement: 'lunar' });
  assert.match(bad.error, /placement must be ovh or mac/);

  const noBin = await runner.spawnHeadless({ kind: 'custom', placement: 'ovh' });
  assert.match(noBin.error, /has no binary/);
});

test('spawnHeadless: detached run captures its log and registers in registry.json', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-runner-'));
  const state = path.join(root, 'state');
  fs.mkdirSync(state, { recursive: true });
  const prev = process.env.ROOSTR_STATE_DIR;
  process.env.ROOSTR_STATE_DIR = state;
  let pid = null;
  try {
    const script = "process.stdout.write('runner-hello\\n');setInterval(function () {}, 1000);";
    const r = await runner.spawnHeadless({
      kind: 'custom',
      bin: process.execPath,
      args: ['-e', script],
      task: 'smoke run',
      owner: 'enrique',
      placement: 'ovh',
      id: 'test-run-1',
    });
    assert.equal(r.error, undefined);
    assert.equal(r.id, 'test-run-1');
    assert.equal(r.state, 'working');
    assert.ok(r.pid > 0);
    pid = r.pid;
    assert.equal(r.logFile, path.join(state, 'logs', 'test-run-1.log'));

    // The log is created 0600 and fills with the child's output.
    assert.equal(fs.statSync(r.logFile).mode & 0o777, 0o600);
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !/runner-hello/.test(readFileSafe(r.logFile))) {
      await delay(50);
    }
    assert.match(readFileSafe(r.logFile), /runner-hello/);

    const regFile = path.join(state, 'registry.json');
    const entry = workersOf(regFile).find((w) => w.id === 'test-run-1');
    assert.ok(entry, 'registry holds the run');
    assert.equal(entry.mode, 'headless');
    assert.equal(entry.state, 'working');
    assert.equal(entry.pid, pid);
    assert.equal(entry.kind, 'custom');
    assert.equal(entry.effortSupported, false);
    assert.equal(entry.owner, 'enrique');
    assert.equal(entry.task, 'smoke run');
    assert.equal(entry.placement, 'ovh');
    assert.equal(entry.logFile, r.logFile);
    assert.ok(entry.command.startsWith(process.execPath));
    assert.equal(typeof entry.startedAt, 'string');

    // Tail reads the last lines back, and an unknown id is empty.
    assert.match(runner.tailLog('test-run-1', 5), /runner-hello/);
    assert.equal(runner.tailLog('no-such-run', 5), '');
    assert.equal(runner.tailLog('../../etc/passwd', 5), '');

    // A live pid refreshes as alive.
    const alive = await runner.refreshHeadless();
    assert.equal(alive.checked, 1);
    assert.equal(alive.alive, 1);

    // After the process exits, the run is closed out.
    process.kill(pid, 'SIGTERM');
    const gone = Date.now() + 5000;
    let refreshed = alive;
    while (Date.now() < gone && refreshed.done === 0) {
      await delay(100);
      refreshed = await runner.refreshHeadless();
    }
    assert.equal(refreshed.alive, 0);
    assert.equal(refreshed.done, 1);
    assert.equal(workersOf(regFile).find((w) => w.id === 'test-run-1').state, 'done');
  } finally {
    if (pid) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
    if (prev === undefined) delete process.env.ROOSTR_STATE_DIR;
    else process.env.ROOSTR_STATE_DIR = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('claude defaults allow routine work and deny push, docker, rm -rf and systemctl', () => {
  for (const rule of ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash(npm test:*)', 'Bash(git commit:*)', 'Bash(sed -n:*)']) {
    assert.ok(runner.CLAUDE_ALLOWED_TOOLS.includes(rule), rule);
  }
  assert.deepEqual([...runner.CLAUDE_DISALLOWED_TOOLS], [
    'Bash(git push:*)', 'Bash(docker:*)', 'Bash(rm -rf:*)', 'Bash(systemctl:*)',
  ]);
});

test('spawnHeadless: config.json replaces the claude tool lists', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-runner-claude-'));
  const prev = process.env.ROOSTR_CONFIG;
  process.env.ROOSTR_CONFIG = path.join(root, 'config.json');
  try {
    fs.writeFileSync(process.env.ROOSTR_CONFIG, JSON.stringify({
      claude: { allowedTools: ['Read', 'Bash(make:*)'], disallowedTools: [] },
    }));
    let argv = null;
    const out = await runner.spawnHeadless(
      { kind: 'claude', task: 't', id: 'claude-cfg', logsDir: root, registryFile: path.join(root, 'registry.json') },
      {
        spawn: (bin, args) => {
          argv = args;
          return { pid: 4242, on() {}, unref() {} };
        },
        samplePidRssKb: async () => null,
      },
    );
    assert.equal(out.error, undefined);
    assert.equal(argv[argv.indexOf('--allowedTools') + 1], 'Read,Bash(make:*)');
    assert.equal(argv.includes('--disallowedTools'), false);
  } finally {
    if (prev === undefined) delete process.env.ROOSTR_CONFIG;
    else process.env.ROOSTR_CONFIG = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('refreshHeadless: a pid or group missing from the table but still running stays working', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-runner-live-'));
  try {
    const regFile = path.join(root, 'registry.json');
    const logFile = path.join(root, 'exited.log');
    fs.writeFileSync(`${logFile}.exit`, '2\n');
    fs.writeFileSync(regFile, JSON.stringify({
      workers: [
        { id: 'unlisted', mode: 'headless', state: 'working', pid: 5001 },
        { id: 'orphaned', mode: 'headless', state: 'working', pid: 5002 },
        { id: 'exited', mode: 'headless', state: 'working', pid: 5003, logFile },
      ],
    }));
    const failedTable = new Map();
    failedTable.complete = false;
    const result = await runner.refreshHeadless({
      registryFile: regFile,
      logsDir: root,
      processTable: async () => failedTable,
      processAlive: (pid) => pid === 5001,
      groupAlive: (pid) => pid !== 5001,
    });
    assert.equal(result.alive, 2);
    assert.equal(result.failed, 1);
    assert.deepEqual(workersOf(regFile).map((w) => w.state), ['working', 'working', 'failed']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('refreshHeadless: marks a dead pid done and a recorded failure failed', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-runner-refresh-'));
  const prev = process.env.ROOSTR_STATE_DIR;
  process.env.ROOSTR_STATE_DIR = root;
  try {
    const regFile = path.join(root, 'registry.json');
    fs.writeFileSync(regFile, `${JSON.stringify({
      workers: [
        { id: 'ghost', mode: 'headless', state: 'working', pid: 2147483600, rssKb: null },
        { id: 'broke', mode: 'headless', state: 'working', pid: 2147483601, exitCode: 2, rssKb: null },
        { id: 'pane', mode: 'pane', state: 'working', pid: 2147483602, rssKb: null },
        { id: 'closed', mode: 'headless', state: 'done', pid: 2147483603, rssKb: null },
      ],
    }, null, 2)}\n`);

    const result = await runner.refreshHeadless();
    assert.equal(result.checked, 2);
    assert.equal(result.done, 1);
    assert.equal(result.failed, 1);
    assert.equal(result.alive, 0);
    // Pane rows and terminal runs are left untouched.
    const byId = Object.fromEntries(workersOf(regFile).map((w) => [w.id, w]));
    assert.equal(byId.ghost.state, 'done');
    assert.equal(byId.broke.state, 'failed');
    assert.equal(byId.pane.state, 'working');
    assert.equal(byId.closed.state, 'done');
  } finally {
    if (prev === undefined) delete process.env.ROOSTR_STATE_DIR;
    else process.env.ROOSTR_STATE_DIR = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('registry round trip: reads a bare array, writes back the same container', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-runner-shape-'));
  try {
    const file = path.join(root, 'registry.json');
    fs.writeFileSync(file, `${JSON.stringify([{ id: 'a', mode: 'headless' }])}\n`);
    const read = runner.readRegistry(file);
    assert.equal(read.container, 'array');
    assert.equal(read.workers.length, 1);
    runner.writeRegistry(file, read.workers.concat({ id: 'b', mode: 'headless' }), read.container, read.extra);
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(Array.isArray(doc));
    assert.deepEqual(doc.map((w) => w.id), ['a', 'b']);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('main: help, usage errors, logs, and refresh --json', async () => {
  let out = '';
  let err = '';
  const io = {
    stdout: { write: (s) => { out += s; } },
    stderr: { write: (s) => { err += s; } },
  };

  assert.equal(await runner.main(['--help'], io), 0);
  assert.match(out, /usage: roostr run/);

  out = ''; err = '';
  assert.equal(await runner.main(['--bogus'], io), 2);
  assert.match(err, /unknown option/);

  out = ''; err = '';
  assert.equal(await runner.main(['--kind', 'opencode'], io), 2);
  assert.match(err, /--task is required/);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-runner-main-'));
  const prev = process.env.ROOSTR_STATE_DIR;
  process.env.ROOSTR_STATE_DIR = root;
  try {
    fs.mkdirSync(path.join(root, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'logs', 'run-9.log'), 'one\ntwo\nthree\n');
    fs.writeFileSync(path.join(root, 'registry.json'), `${JSON.stringify({
      workers: [{ id: 'ghost', mode: 'headless', state: 'working', pid: 2147483600, rssKb: null }],
    })}\n`);

    out = ''; err = '';
    assert.equal(await runner.main(['logs', 'run-9', '--lines', '2'], io), 0);
    assert.equal(out, 'two\nthree\n');

    out = ''; err = '';
    assert.equal(await runner.main(['logs', 'run-9', '--json'], io), 0);
    assert.equal(JSON.parse(out).text, 'one\ntwo\nthree');

    out = ''; err = '';
    assert.equal(await runner.main(['refresh', '--json'], io), 0, err);
    const refreshed = JSON.parse(out);
    assert.equal(refreshed.checked, 1);
    assert.equal(refreshed.done, 1);
  } finally {
    if (prev === undefined) delete process.env.ROOSTR_STATE_DIR;
    else process.env.ROOSTR_STATE_DIR = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('buildRunnerCommand(dsh): patch order, add-dir, session resume, no flags', () => {
  assert.deepEqual(
    runner.buildRunnerCommand('dsh', { task: 'do it', id: 'w1' }),
    {
      bin: 'dsh',
      args: [
        '--profile', 'headless',
        '--patch', runner.dshProvidersPatch({}),
        '--patch', runner.dshOverlayPath('w1', {}),
        '--json', '--permission-mode', 'workspace-write', '--approval-policy', 'never',
        'do it',
      ],
    },
  );
  // A git common dir is added so commits from a worktree work.
  assert.deepEqual(
    runner.buildRunnerCommand('dsh', { task: 't', id: 'w2', gitCommonDir: '/repo/.git' }),
    {
      bin: 'dsh',
      args: [
        '--profile', 'headless',
        '--patch', runner.dshProvidersPatch({}),
        '--patch', runner.dshOverlayPath('w2', {}),
        '--json', '--permission-mode', 'workspace-write', '--approval-policy', 'never',
        '--add-dir', '/repo/.git',
        't',
      ],
    },
  );
  // Resume adds --session-id just before the task.
  const resumed = runner.buildRunnerCommand('dsh', { task: 'again', id: 'w3', session: 'sess-9' });
  assert.deepEqual(resumed.args.slice(-3), ['--session-id', 'sess-9', 'again']);
  // dsh has no --model/--effort flag even when both are set.
  const withModel = runner.buildRunnerCommand('dsh', { task: 't', id: 'w4', model: 'explabs/deepseek-v4-pro', effort: 'max' });
  assert.ok(!withModel.args.includes('--model'));
  assert.ok(!withModel.args.includes('--effort'));
});

test('dsh overlay: yaml carries provider, model and effort only', () => {
  assert.equal(
    runner.dshOverlayYaml('explabs/deepseek-v4.1-flash', 'high'),
    '- id: agent-default-model\n  config:\n    provider: explabs\n    model: deepseek-v4.1-flash\n    reasoningEffort: high\n',
  );
  // A bare model id keeps the explabs route.
  assert.match(runner.dshOverlayYaml('deepseek-v4-pro', null), /provider: explabs\n    model: deepseek-v4-pro\n/);
  assert.ok(!runner.dshOverlayYaml('deepseek-v4-pro', null).includes('reasoningEffort'));
  // The written file is 0600 and lands under the runs dir.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-dsh-'));
  try {
    const file = runner.writeDshOverlay('w9', 'explabs/deepseek-v4.1-flash', 'low', { dshDir: root });
    assert.equal(file, path.join(root, 'runs', 'w9.yml'));
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.match(fs.readFileSync(file, 'utf8'), /reasoningEffort: low/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readDshKey: uses the injected key and never needs the real secrets file', () => {
  assert.equal(runner.readDshKey({ dshKey: 'sk-test-123' }), 'sk-test-123');
  assert.equal(runner.dshKeyFile({ dshKeyFile: '/tmp/x/explabs_api_key' }), '/tmp/x/explabs_api_key');
});

test('parseDshEvents: folds session, usage and final text from NDJSON', () => {
  const text = [
    '{"type":"session","sessionId":"sess-abc"}',
    '{"type":"status","phase":"step_end","usage":{"inputTokens":120,"outputTokens":30,"totalTokens":150}}',
    '{"type":"tool_call","name":"read"}',
    '{"type":"status","phase":"step_end","usage":{"inputTokens":10,"outputTokens":5,"totalTokens":15}}',
    '{"type":"final","sessionId":"sess-abc","reason":{"kind":"completed"},"text":"PONG"}',
  ].join('\n');
  const parsed = runner.parseDshEvents(text);
  assert.equal(parsed.sessionId, 'sess-abc');
  assert.deepEqual(parsed.usage, { promptTokens: 130, completionTokens: 35, totalTokens: 165 });
  assert.equal(parsed.finalText, 'PONG');
  assert.equal(parsed.reason, 'completed');
  // Noise and partial lines are skipped, and no usage means no usage object.
  assert.deepEqual(runner.parseDshEvents('not json\n{"type":"final","text":"ok"}\n{'), {
    sessionId: null, usage: null, finalText: 'ok', reason: null,
  });
});

test('spawnHeadless(dsh): writes the overlay, key only in the child env', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-runner-dsh-'));
  const state = path.join(root, 'state');
  fs.mkdirSync(state, { recursive: true });
  const prev = process.env.ROOSTR_STATE_DIR;
  process.env.ROOSTR_STATE_DIR = state;
  let captured = null;
  try {
    const fakeSpawn = (bin, args, opts) => {
      captured = { bin, args, opts };
      return { pid: 4321, on: () => {}, unref: () => {} };
    };
    const r = await runner.spawnHeadless({
      kind: 'dsh',
      task: 'Reply PONG',
      id: 'dsh-run-1',
      model: 'explabs/deepseek-v4.1-flash',
      effort: 'low',
      cwd: root,
      dshDir: path.join(root, 'dsh'),
      dshKey: 'sk-injected',
      gitCommonDir: '/repo/.git',
      placement: 'ovh',
    }, { spawn: fakeSpawn, samplePidRssKb: async () => null, execFileSync: () => '/repo/.git\n' });
    assert.equal(r.error, undefined, r.error);
    assert.equal(r.id, 'dsh-run-1');
    // The overlay was written with model + effort and is not in argv.
    const overlay = fs.readFileSync(path.join(root, 'dsh', 'runs', 'dsh-run-1.yml'), 'utf8');
    assert.match(overlay, /provider: explabs/);
    assert.match(overlay, /model: deepseek-v4.1-flash/);
    assert.match(overlay, /reasoningEffort: low/);
    // The key is in the child environment only, never in the argv or the log.
    assert.equal(captured.opts.env.EXPLABS_API_KEY, 'sk-injected');
    assert.ok(!captured.args.join(' ').includes('sk-injected'));
    const registryText = fs.readFileSync(path.join(state, 'registry.json'), 'utf8');
    assert.ok(!registryText.includes('sk-injected'));
    // The registry row records dsh with the resolved effort.
    const entry = JSON.parse(registryText).workers.find((w) => w.id === 'dsh-run-1');
    assert.equal(entry.kind, 'dsh');
    assert.equal(entry.effort, 'low');
    assert.equal(entry.effortSupported, true);
    assert.equal(entry.model, 'explabs/deepseek-v4.1-flash');
  } finally {
    if (prev === undefined) delete process.env.ROOSTR_STATE_DIR;
    else process.env.ROOSTR_STATE_DIR = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('spawnHeadless: opencode effort is recorded null, never the request', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-runner-oc-'));
  const state = path.join(root, 'state');
  fs.mkdirSync(state, { recursive: true });
  const prev = process.env.ROOSTR_STATE_DIR;
  process.env.ROOSTR_STATE_DIR = state;
  try {
    const fakeSpawn = () => ({ pid: 5555, on: () => {}, unref: () => {} });
    const r = await runner.spawnHeadless({
      kind: 'opencode',
      task: 't',
      id: 'oc-run-1',
      model: 'explabs/deepseek-v4.1-flash',
      effort: 'high',
      cwd: root,
      placement: 'ovh',
    }, { spawn: fakeSpawn, samplePidRssKb: async () => null });
    assert.equal(r.error, undefined, r.error);
    const entry = JSON.parse(fs.readFileSync(path.join(state, 'registry.json'), 'utf8'))
      .workers.find((w) => w.id === 'oc-run-1');
    assert.equal(entry.effort, null);
    assert.equal(entry.effortSupported, false);
  } finally {
    if (prev === undefined) delete process.env.ROOSTR_STATE_DIR;
    else process.env.ROOSTR_STATE_DIR = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('spawnHeadless(dsh): refuses an effort the model does not support', async () => {
  const r = await runner.spawnHeadless({
    kind: 'dsh',
    task: 't',
    id: 'dsh-bad',
    model: 'explabs/deepseek-v4.1-flash',
    effort: 'medium',
    cwd: '/tmp',
    dshKey: 'sk-x',
  }, { samplePidRssKb: async () => null });
  assert.match(r.error, /does not support effort "medium"/);
});

test('main(dsh): refuses an unsupported effort before spawning', async () => {
  let err = '';
  const io = {
    stdout: { write: () => true },
    stderr: { write: (s) => { err += s; } },
  };
  assert.equal(await runner.main([
    '--kind', 'dsh', '--model', 'explabs/deepseek-v4.1-flash', '--effort', 'medium', '--task', 't', '--cwd', '/tmp',
  ], io), 2);
  assert.match(err, /does not support effort "medium"/);
});

test('refreshHeadless: folds dsh session and usage from the log onto the row', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-runner-dsh-refresh-'));
  const prev = process.env.ROOSTR_STATE_DIR;
  process.env.ROOSTR_STATE_DIR = root;
  try {
    fs.mkdirSync(path.join(root, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(root, 'logs', 'dsh-1.log'), [
      '{"type":"session","sessionId":"sess-xyz"}',
      '{"type":"status","phase":"step_end","usage":{"inputTokens":100,"outputTokens":20,"totalTokens":120}}',
      '{"type":"final","sessionId":"sess-xyz","reason":{"kind":"completed"},"text":"PONG"}',
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(root, 'registry.json'), `${JSON.stringify({
      workers: [{ id: 'dsh-1', kind: 'dsh', mode: 'headless', state: 'working', pid: 2147483600, rssKb: null }],
    })}\n`);
    const result = await runner.refreshHeadless({ processTable: async () => new Map() });
    assert.equal(result.done, 1);
    const entry = JSON.parse(fs.readFileSync(path.join(root, 'registry.json'), 'utf8'))
      .workers.find((w) => w.id === 'dsh-1');
    assert.equal(entry.session, 'sess-xyz');
    assert.deepEqual(entry.usage, { promptTokens: 100, completionTokens: 20, totalTokens: 120 });
  } finally {
    if (prev === undefined) delete process.env.ROOSTR_STATE_DIR;
    else process.env.ROOSTR_STATE_DIR = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('refreshHeadless: records stage exit outcome once when worker with runId terminates', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-runner-exit-'));
  const prev = process.env.ROOSTR_STATE_DIR;
  process.env.ROOSTR_STATE_DIR = root;
  try {
    const regFile = path.join(root, 'registry.json');
    const ledgerFile = path.join(root, 'ledger.jsonl');
    const startedAt = '2026-11-26T10:00:00.000Z';
    fs.writeFileSync(regFile, `${JSON.stringify({
      workers: [
        { id: 'w-pass', runId: 'run-pass-1', mode: 'headless', state: 'working', pid: 2147483600, startedAt, exitCode: 0, rssKb: null },
        { id: 'w-fail', runId: 'run-fail-1', mode: 'headless', state: 'working', pid: 2147483601, startedAt, exitCode: 2, rssKb: null },
      ],
    }, null, 2)}\n`);

    const now = () => new Date('2026-11-26T10:01:00.000Z');
    await runner.refreshHeadless({ ledgerFile, now, processTable: async () => new Map() });
    await runner.refreshHeadless({ ledgerFile, now, processTable: async () => new Map() });

    const rows = fs.readFileSync(ledgerFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(rows.length, 2);
    assert.equal(rows[0].event, 'outcome');
    assert.equal(rows[0].stage, 'exit');
    assert.equal(rows[0].runId, 'run-pass-1');
    assert.equal(rows[0].outcome, 'pass');
    assert.equal(rows[0].durationMs, 60000);
    assert.equal(rows[1].stage, 'exit');
    assert.equal(rows[1].runId, 'run-fail-1');
    assert.equal(rows[1].outcome, 'fail');
    assert.equal(rows[1].exitCode, 2);

    const byId = Object.fromEntries(workersOf(regFile).map((w) => [w.id, w]));
    assert.equal(byId['w-pass'].exitOutcomeRecorded, true);
    assert.equal(byId['w-fail'].exitOutcomeRecorded, true);
  } finally {
    if (prev === undefined) delete process.env.ROOSTR_STATE_DIR;
    else process.env.ROOSTR_STATE_DIR = prev;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

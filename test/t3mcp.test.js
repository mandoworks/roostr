'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const t3mcp = require('../src/t3mcp');
const t3remote = require('../src/t3remote');
const t3 = require('../src/t3');
const runner = require('../src/runner');
const governor = require('../src/governor');

const ENV = ['ROOSTR_T3_REMOTE_HOST', 'ROOSTR_T3_REMOTE_MAP', 'ROOSTR_T3_TRANSPORT', 'ROOSTR_T3_MCP_URL', 'ROOSTR_T3_MCP_ENVIRONMENT_ID', 'ROOSTR_T3_MCP_TOKEN'];

function tempDir(prefix = 'roostr-t3mcp-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function tokenFixture(dir, { mode = 0o600, token = 'secret-token' } = {}) {
  const file = path.join(dir, 't3-mcp-token');
  fs.writeFileSync(file, `${token}\n`, { mode });
  fs.chmodSync(file, mode);
  return file;
}

// A fake fetch that records the JSON-RPC envelope and answers from the handler.
// A handler may return `{ result }`, `{ status, text }` or `{ reject }`.
function fakeFetch(handler = () => ({})) {
  const calls = [];
  const fn = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, init, body });
    const answer = handler(body, calls.length) || {};
    if (answer.reject) throw answer.reject;
    return {
      ok: answer.ok !== false,
      status: answer.status || 200,
      headers: {
        get: (name) => (answer.headers && answer.headers[String(name).toLowerCase()]) || null,
      },
      text: async () => (answer.text !== undefined
        ? answer.text
        : JSON.stringify({ jsonrpc: '2.0', id: body.id, result: answer.result === undefined ? {} : answer.result })),
    };
  };
  fn.calls = calls;
  return fn;
}

const toolCalls = (fetch) => fetch.calls.filter((c) => c.body.method === 'tools/call');

function baseHandler() {
  return (body) => {
    if (body.method === 'initialize') return { result: { protocolVersion: '2025-06-18' } };
    if (body.method === 'notifications/initialized') return { result: {} };
    if (body.method === 'tools/call' && body.params.name === 't3_project_list') {
      return { result: { structuredContent: { projects: [{ id: 'pr-1', workspaceRoot: '/mnt/mac/repo/pkg' }] } } };
    }
    return { result: {} };
  };
}

function info(mcpUrl = 'http://mac.local:7777') {
  return { mcpUrl, environmentId: 'env-1' };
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

function fakeExec(responder = () => ({})) {
  const calls = [];
  const fn = (bin, args, options, cb) => {
    calls.push({ bin, args, options });
    if (bin === 'node' || bin === process.execPath) {
      cb(null, '', '');
      return;
    }
    const answer = responder(bin, args) || {};
    cb(answer.error || null, answer.stdout || '', answer.stderr || '');
  };
  fn.calls = calls;
  return fn;
}

function fakeSpawn(captured) {
  return (bin, args, options) => {
    captured.push({ bin, args, options });
    return { pid: 4242, on() {}, unref() {} };
  };
}

function remoteSettings(extra = {}) {
  return {
    sshHost: 'mac',
    cwdMap: { '/tmp/local-repo': '/mnt/mac/repo' },
    connectTimeoutMs: 2000,
    transport: 'mcp',
    mcpUrl: 'http://mac.local:7777',
    environmentId: 'env-1',
    ...extra,
  };
}

function withEnv(fn) {
  const previous = {};
  for (const key of ENV) previous[key] = process.env[key];
  for (const key of ENV) delete process.env[key];
  t3remote.resetProbe();
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const key of ENV) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
      t3remote.resetProbe();
    });
}

test('envelope: POST JSON-RPC 2.0 to /mcp with a bearer header and no token in the URL', () => withEnv(async () => {
  const dir = tempDir();
  try {
    const tokenFile = tokenFixture(dir);
    const fetch = fakeFetch(() => ({ result: { tools: [] } }));
    await t3mcp.rpc('tools/list', { x: 1 }, { ...info(), tokenFile, fetch });
    const call = fetch.calls[0];
    assert.equal(call.url, 'http://mac.local:7777/mcp');
    assert.equal(call.init.method, 'POST');
    assert.equal(call.init.headers.authorization, 'Bearer secret-token');
    assert.match(call.init.headers['content-type'], /application\/json/);
    assert.equal(call.body.jsonrpc, '2.0');
    assert.equal(call.body.method, 'tools/list');
    assert.deepEqual(call.body.params, { x: 1 });
    assert.ok(call.body.id);
    assert.equal(call.url.includes('secret-token'), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}));

test('endpoint: a trailing slash or an existing /mcp is not doubled', () => {
  assert.equal(t3mcp.endpoint({ mcpUrl: 'http://mac.local:7777/' }), 'http://mac.local:7777/mcp');
  assert.equal(t3mcp.endpoint({ mcpUrl: 'http://mac.local:7777/mcp' }), 'http://mac.local:7777/mcp');
  assert.throws(() => t3mcp.endpoint({ mcpUrl: 'ftp://mac' }), /mcpUrl/);
});

test('initialize then tools/list: protocol version, client name and tool names', () => withEnv(async () => {
  const dir = tempDir();
  try {
    const tokenFile = tokenFixture(dir);
    const seen = [];
    const fetch = fakeFetch((body) => {
      seen.push(body);
      if (body.method === 'initialize') return { result: { protocolVersion: '2025-06-18' } };
      if (body.method === 'notifications/initialized') return { result: {} };
      return { result: { tools: [{ name: 't3_thread_launch' }, { name: 't3_thread_send' }] } };
    });
    const tools = await t3mcp.listTools({ ...info(), tokenFile, fetch });
    assert.deepEqual(tools.map((t) => t.name), ['t3_thread_launch', 't3_thread_send']);
    assert.equal(seen[0].method, 'initialize');
    assert.equal(seen[0].params.clientInfo.name, 'roostr');
    assert.ok(seen[0].params.protocolVersion);
    assert.deepEqual(seen[1].params, {});
    assert.equal(seen[2].method, 'tools/list');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}));

test('launch args: projectId, title, modelSelection, message and environmentId', () => withEnv(async () => {
  const dir = tempDir();
  try {
    const tokenFile = tokenFixture(dir);
    const fetch = fakeFetch((body) => {
      if (body.method === 'tools/call' && body.params.name === 't3_thread_launch') {
        return { result: { structuredContent: { threadId: 'th-9', link: 'l' } } };
      }
      return baseHandler()(body);
    });
    const out = await t3mcp.launch({
      project: '/mnt/mac/repo/pkg',
      title: 'w-1',
      provider: 'claude',
      model: 'opus',
      task: 'do it',
      option: ['effort=low'],
    }, { ...info(), tokenFile, fetch });
    assert.equal(out.threadId, 'th-9');
    assert.equal(out.link, 'l');
    // The project path is resolved to the id the tool actually takes.
    const listCall = toolCalls(fetch).find((c) => c.body.params.name === 't3_project_list');
    assert.ok(listCall);
    const call = toolCalls(fetch).find((c) => c.body.params.name === 't3_thread_launch');
    assert.deepEqual(call.body.params.arguments, {
      projectId: 'pr-1',
      title: 'w-1',
      message: 'do it',
      modelSelection: { instanceId: 'claude', model: 'opus', options: [{ id: 'effort', value: 'low' }] },
      environmentId: 'env-1',
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}));

test('launch: an unregistered path is created as a project once', () => withEnv(async () => {
  const dir = tempDir();
  try {
    const tokenFile = tokenFixture(dir);
    const fetch = fakeFetch((body) => {
      if (body.method === 'tools/call' && body.params.name === 't3_project_create') {
        return { result: { structuredContent: { id: 'pr-new' } } };
      }
      if (body.method === 'tools/call' && body.params.name === 't3_thread_launch') {
        return { result: { structuredContent: { threadId: 'th-2' } } };
      }
      return baseHandler()(body);
    });
    await t3mcp.launch({ project: '/elsewhere/repo', title: 'w', provider: 'p', task: 't' }, { ...info(), tokenFile, fetch });
    const create = toolCalls(fetch).find((c) => c.body.params.name === 't3_project_create');
    assert.deepEqual(create.body.params.arguments, { title: 'repo', workspaceRoot: '/elsewhere/repo', environmentId: 'env-1' });
    const launch = toolCalls(fetch).find((c) => c.body.params.name === 't3_thread_launch');
    assert.equal(launch.body.params.arguments.projectId, 'pr-new');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}));

test('launch without environmentId does not send the field', () => withEnv(async () => {
  const dir = tempDir();
  try {
    const tokenFile = tokenFixture(dir);
    const fetch = fakeFetch((body) => {
      if (body.method === 'tools/call' && body.params.name === 't3_thread_launch') {
        return { result: { structuredContent: { threadId: 'th-1' } } };
      }
      return baseHandler()(body);
    });
    await t3mcp.launch({ project: '/mnt/mac/repo/pkg', title: 'w', provider: 'p' }, { mcpUrl: 'http://mac:1', tokenFile, fetch });
    assert.equal('environmentId' in toolCalls(fetch)[0].body.params.arguments, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}));

test('status mapping: terminal vocabulary matches threadStatus and blocked ends the wait', () => withEnv(async () => {
  const dir = tempDir();
  try {
    const tokenFile = tokenFixture(dir);
    const table = {
      done: 'done', complete: 'done', completed: 'done', settled: 'done',
      failed: 'failed', error: 'failed', stopped: 'stopped', cancelled: 'stopped',
      working: 'working', running: 'working',
    };
    for (const [raw, expected] of Object.entries(table)) {
      assert.equal(t3mcp.normalizeStatus(raw), expected, raw);
    }
    const threads = [
      { threadId: 'th-1', status: 'done', link: 'l' },
      { threadId: 'th-2', status: 'cancelled' },
      { threadId: 'th-3', status: 'working', pendingRequestCount: 1 },
    ];
    const fetch = fakeFetch((body) => {
      if (body.method === 'tools/call') {
        const id = body.params.arguments.threadId;
        if (body.params.name === 't3_thread_read') {
          return { result: { structuredContent: { thread: threads.find((r) => r.threadId === id) || null } } };
        }
        if (body.params.name === 't3_thread_list') {
          return { result: { structuredContent: { threads } } };
        }
        return { result: { structuredContent: {} } };
      }
      return baseHandler()(body);
    });
    const options = { ...info(), tokenFile, fetch, pollMs: 25, timeoutMs: 500 };
    const done = await t3mcp.wait('th-1', options);
    assert.equal(done.status, 'done');
    assert.equal(done.link, 'l');
    const stopped = await t3mcp.wait('th-2', options);
    assert.equal(stopped.status, 'stopped');
    const blocked = await t3mcp.wait('th-3', options);
    assert.equal(blocked.blocked, true);
    assert.equal(blocked.status, 'working');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}));

test('wait: a never-terminal thread times out instead of hanging', () => withEnv(async () => {
  const dir = tempDir();
  try {
    const tokenFile = tokenFixture(dir);
    const fetch = fakeFetch((body) => {
      if (body.method === 'tools/call' && body.params.name === 't3_thread_read') {
        return { result: { structuredContent: { thread: { threadId: 'th-1', status: 'working' } } } };
      }
      if (body.method === 'tools/call' && body.params.name === 't3_thread_wait') {
        return { result: { structuredContent: { threadId: 'th-1', status: 'working', timedOut: false } } };
      }
      return baseHandler()(body);
    });
    const started = Date.now();
    const out = await t3mcp.wait('th-1', { ...info(), tokenFile, fetch, pollMs: 25, timeoutMs: 150 });
    assert.equal(out.timedOut, true);
    assert.equal(out.status, 'working');
    assert.ok(Date.now() - started >= 120);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}));

test('token: the file must exist, be non-empty, and 0600 marks a clean mode', () => withEnv(() => {
  const dir = tempDir();
  try {
    const missing = path.join(dir, 'nope');
    assert.equal(t3mcp.tokenState({ tokenFile: missing }).ok, false);
    assert.equal(t3mcp.hasToken({ tokenFile: missing }), false);

    const empty = path.join(dir, 'empty');
    fs.writeFileSync(empty, '', { mode: 0o600 });
    assert.equal(t3mcp.tokenState({ tokenFile: empty }).ok, false);

    const tight = tokenFixture(dir, { mode: 0o600 });
    const tightState = t3mcp.tokenState({ tokenFile: tight });
    assert.equal(tightState.ok, true);
    assert.equal(tightState.modeOk, true);

    const loose = tokenFixture(dir, { mode: 0o644, token: 'loose' });
    const looseState = t3mcp.tokenState({ tokenFile: loose });
    assert.equal(looseState.ok, true);
    assert.equal(looseState.modeOk, false);
    assert.equal(looseState.mode, 0o644);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}));

test('selection: mcp needs the setting, an endpoint and a token, otherwise ssh', () => withEnv(() => {
  const dir = tempDir();
  try {
    const tokenFile = tokenFixture(dir);
    assert.deepEqual(t3remote.transportFor({ transport: 'ssh', mcpUrl: 'http://mac:1' }), {
      transport: 'ssh', reason: 'transport is ssh',
    });
    assert.equal(t3remote.transportFor({ transport: 'mcp', mcpUrl: '', tokenFile }).transport, 'ssh');
    assert.equal(t3remote.transportFor({ transport: 'mcp', mcpUrl: 'http://mac:1', tokenFile: path.join(dir, 'x') }).transport, 'ssh');
    assert.equal(t3remote.transportFor({ transport: 'mcp', mcpUrl: 'http://mac:1', tokenFile }).transport, 'mcp');

    process.env.ROOSTR_T3_TRANSPORT = 'mcp';
    process.env.ROOSTR_T3_MCP_URL = 'http://other:2';
    const s = t3remote.settings({ t3Remote: { transport: 'ssh', mcpUrl: 'http://mac:1' } });
    assert.equal(s.transport, 'mcp');
    assert.equal(s.mcpUrl, 'http://other:2');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}));

function spawnFixture() {
  const root = tempDir();
  const state = path.join(root, 'state');
  fs.mkdirSync(state, { recursive: true });
  return { root, state };
}

test('runner: no token means ssh and never touches fetch', () => withEnv(async () => {
  const { root, state } = spawnFixture();
  const previous = process.env.ROOSTR_STATE_DIR;
  process.env.ROOSTR_STATE_DIR = state;
  process.env.ROOSTR_T3_MCP_TOKEN = path.join(state, 'missing-token');
  const captured = [];
  try {
    let fetched = 0;
    const exec = fakeExec((bin, args) => {
      if (args.includes('list')) return { stdout: JSON.stringify({ threads: [{ threadId: 'th-1', title: 'mac-1' }] }) };
      return {};
    });
    const r = await runner.spawnHeadless({
      kind: 't3', task: 'do it', id: 'mac-1', t3Provider: 'claude',
      placement: 'mac', placementReason: 'needs macOS',
      cwd: '/tmp/local-repo/pkg',
      // The real home token file must not make this mcp on one machine only.
      remote: remoteSettings({ tokenFile: path.join(root, 'no-token') }),
      mcpFetch: async () => { fetched += 1; throw new Error('should not fetch'); },
    }, { spawn: fakeSpawn(captured), execFile: exec, samplePidRssKb: async () => null });
    assert.equal(r.error, undefined, r.error);
    assert.equal(fetched, 0);
    assert.equal(captured[0].args[4], 'ssh');
    const entry = JSON.parse(fs.readFileSync(path.join(state, 'registry.json'), 'utf8'))
      .workers.find((w) => w.id === 'mac-1');
    assert.equal(entry.transport, 'ssh');
  } finally {
    if (previous === undefined) delete process.env.ROOSTR_STATE_DIR;
    else process.env.ROOSTR_STATE_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
}));

test('runner: a failed MCP launch falls back to ssh once and records it', () => withEnv(async () => {
  const dir = tempDir();
  const { root, state } = spawnFixture();
  const previous = process.env.ROOSTR_STATE_DIR;
  process.env.ROOSTR_STATE_DIR = state;
  const tokenFile = tokenFixture(dir);
  const captured = [];
  try {
    const fetch = fakeFetch(() => ({ reject: new Error('connect ECONNREFUSED') }));
    const exec = fakeExec((bin, args) => {
      if (args.includes('list')) return { stdout: JSON.stringify({ threads: [{ threadId: 'th-1', title: 'mac-1' }] }) };
      return {};
    });
    const r = await runner.spawnHeadless({
      kind: 't3', task: 'do it', id: 'mac-1', t3Provider: 'claude',
      placement: 'mac', placementReason: 'needs macOS',
      cwd: '/tmp/local-repo/pkg',
      remote: remoteSettings({ tokenFile }),
      mcpFetch: fetch,
    }, { spawn: fakeSpawn(captured), execFile: exec, samplePidRssKb: async () => null });
    assert.equal(r.error, undefined, r.error);
    // Exactly one MCP attempt: initialize failed, then ssh took over for good.
    assert.equal(fetch.calls.length, 1);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].args[4], 'ssh');
    const entry = JSON.parse(fs.readFileSync(path.join(state, 'registry.json'), 'utf8'))
      .workers.find((w) => w.id === 'mac-1');
    assert.equal(entry.transport, 'ssh');
    assert.match(entry.transportFallback, /ECONNREFUSED/);
    assert.equal(entry.session, 'th-1');
    assert.match(fs.readFileSync(entry.logFile, 'utf8'), /mcp unavailable .*using ssh/);
  } finally {
    if (previous === undefined) delete process.env.ROOSTR_STATE_DIR;
    else process.env.ROOSTR_STATE_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
}));

test('runner: MCP launch keeps the contract and leaves no secret in the log or row', () => withEnv(async () => {
  const dir = tempDir();
  const { root, state } = spawnFixture();
  const previous = process.env.ROOSTR_STATE_DIR;
  process.env.ROOSTR_STATE_DIR = state;
  const tokenFile = tokenFixture(dir, { token: 'SUPER-SECRET-XYZ' });
  const captured = [];
  try {
    const fetch = fakeFetch((body) => {
      if (body.method === 'tools/call' && body.params.name === 't3_thread_launch') {
        return { result: { structuredContent: { threadId: 'th-7', link: 'https://t3/thread/th-7' } } };
      }
      return baseHandler()(body);
    });    const r = await runner.spawnHeadless({
      kind: 't3', task: 'do it', id: 'mac-1', t3Provider: 'claude',
      placement: 'mac', placementReason: 'needs macOS',
      cwd: '/tmp/local-repo/pkg',
      remote: remoteSettings({ tokenFile }),
      mcpFetch: fetch,
    }, { spawn: fakeSpawn(captured), execFile: fakeExec(), samplePidRssKb: async () => null });
    assert.equal(r.error, undefined, r.error);
    assert.equal(captured.length, 1);
    assert.equal(path.basename(captured[0].bin), path.basename(process.execPath));
    const entry = JSON.parse(fs.readFileSync(path.join(state, 'registry.json'), 'utf8'))
      .workers.find((w) => w.id === 'mac-1');
    assert.equal(entry.transport, 'mcp');
    assert.equal(entry.session, 'th-7');
    assert.equal(entry.threadLink, 'https://t3/thread/th-7');
    assert.equal(entry.cwd, '/mnt/mac/repo/pkg');
    assert.equal(entry.environmentId, 'env-1');
    assert.equal(entry.command.includes('SUPER-SECRET-XYZ'), false);
    assert.equal(JSON.stringify(entry).includes('SUPER-SECRET-XYZ'), false);
    assert.equal(fs.readFileSync(entry.logFile, 'utf8').includes('SUPER-SECRET-XYZ'), false);
    // The worker invocation is a node poller, never an ssh call.
    assert.equal(captured[0].bin, process.execPath);
    assert.ok(captured[0].args.includes('-e'));
    assert.ok(captured[0].args.join(' ').includes('runWorker'));
  } finally {
    if (previous === undefined) delete process.env.ROOSTR_STATE_DIR;
    else process.env.ROOSTR_STATE_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
}));

test('runner main: mcp health failure reports the fallback and still runs over ssh', () => withEnv(async () => {
  const dir = tempDir();
  const { root, state } = spawnFixture();
  const previous = process.env.ROOSTR_STATE_DIR;
  process.env.ROOSTR_STATE_DIR = state;
  const tokenFile = tokenFixture(dir);
  const streams = io();
  let spawned = 0;
  try {
    const fetch = fakeFetch(() => ({ reject: new Error('HTTP 502') }));
    const exec = fakeExec((bin, args) => {
      if (args[args.length - 1] === 'true') return {};
      if (args.includes('--version')) return { stdout: '0.1.12' };
      if (args.includes('list')) return { stdout: JSON.stringify({ threads: [{ threadId: 'th-1', title: 'x' }] }) };
      return {};
    });
    const code = await runner.main(
      ['--kind', 't3', '--task', 't', '--t3-provider', 'p', '--placement', 'mac', '--mac-reason', 'x', '--id', 'x'],
      {
        ...streams,
        t3Remote: remoteSettings({ tokenFile }),
        execFile: exec,
        mcpFetch: fetch,
        spawn: (bin, args, options) => { spawned += 1; return { pid: 4242, on() {}, unref() {} }; },
        samplePidRssKb: async () => null,
      },
    );
    assert.equal(code, 0, streams.err);
    assert.equal(spawned, 1);
    assert.match(streams.err, /mcp unavailable \(.*HTTP 502\); using ssh/);
    assert.equal(fetch.calls.length, 1);
  } finally {
    if (previous === undefined) delete process.env.ROOSTR_STATE_DIR;
    else process.env.ROOSTR_STATE_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
}));

test('t3 status: an MCP error falls back to ssh once and notes it', () => withEnv(async () => {
  const dir = tempDir();
  try {
    const tokenFile = tokenFixture(dir);
    const fetch = fakeFetch(() => ({ reject: new Error('timeout') }));
    const notes = [];
    const exec = fakeExec(() => ({
      stdout: JSON.stringify({ thread: { threadId: 'th-1', status: 'done', link: 'l' } }),
    }));
    const st = await t3.threadStatus('th-1', {
      remote: remoteSettings({ tokenFile }),
      fetch,
      execFile: exec,
      onFallback: (note) => notes.push(note),
    });
    assert.equal(st.status, 'done');
    assert.equal(fetch.calls.length, 1);
    assert.equal(exec.calls.length, 1);
    assert.equal(exec.calls[0].args[4], 'mac');
    assert.equal(notes.length, 1);
    assert.equal(notes[0].transport, 'ssh');
    assert.match(notes[0].error, /timeout/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}));

test('reap: an MCP row stops its server-side thread, an ssh row does not', () => {
  const base = (transport) => ({
    record: {
      id: 'w', pid: 42, command: 'node x', transport, session: 'th-1',
      mcpUrl: 'http://mac:1', environmentId: 'env',
    },
    pid: 42,
    command: 'node x',
    processTable: new Map([[42, { command: 'node x' }]]),
    killImpl: () => {},
    registry: { appendClosedSession() {}, updateStatus() {} },
  });

  const mcpStops = [];
  const mcpResult = governor.reapWorker({
    ...base('mcp'),
    stopThread: (record) => mcpStops.push(record.session),
  });
  assert.equal(mcpResult.killed, true);
  assert.deepEqual(mcpStops, ['th-1']);

  const sshStops = [];
  const sshResult = governor.reapWorker({
    ...base('ssh'),
    stopThread: (record) => sshStops.push(record.session),
  });
  assert.equal(sshResult.killed, true);
  assert.deepEqual(sshStops, []);
});

test('worker invocation carries no secret and is a node bootstrap', () => {
  const built = t3mcp.threadInvocation({ threadId: 'th-1', options: info() });
  assert.equal(built.bin, process.execPath);
  assert.equal(built.args[0], '-e');
  assert.ok(built.args[2].endsWith('t3mcp.js'));
  const payload = JSON.parse(built.args[3]);
  assert.equal(payload.threadId, 'th-1');
  assert.equal(payload.options.mcpUrl, 'http://mac.local:7777');
});

test('runWorker: exit 2 on blocked, 1 on failure and 0 on done', () => withEnv(async () => {
  const dir = tempDir();
  const writes = [];
  const write = process.stdout.write;
  process.stdout.write = (s) => { writes.push(String(s)); return true; };
  try {
    const tokenFile = tokenFixture(dir);
    const runOnce = async (threadId, status, blocked = false) => {
      const fetch = fakeFetch((body) => {
        if (body.method === 'tools/call') {
          const row = { threadId, status, ...(blocked ? { pendingRequestCount: 1 } : {}) };
          if (body.params.name === 't3_thread_read') {
            return { result: { structuredContent: { thread: row, items: [{ position: 0, type: 'user_message', text: 'log line' }] } } };
          }
          if (body.params.name === 't3_thread_list') {
            return { result: { structuredContent: { threads: [row] } } };
          }
          if (body.params.name === 't3_thread_wait') {
            return { result: { structuredContent: { threadId, status, timedOut: false } } };
          }
          return { result: { structuredContent: { text: 'log line' } } };
        }
        return baseHandler()(body);
      });
      await t3mcp.runWorker({
        threadId,
        options: { ...info(), tokenFile, fetch, pollMs: 10, timeoutMs: 200 },
      });
      return process.exitCode;
    };
    assert.equal(await runOnce('th-1', 'done'), 0);
    assert.match(writes.join(''), /"status":"done"/);
    assert.equal(await runOnce('th-bad', 'failed'), 1);
    assert.equal(await runOnce('th-blocked', 'working', true), 2);
  } finally {
    process.stdout.write = write;
    process.exitCode = 0;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}));

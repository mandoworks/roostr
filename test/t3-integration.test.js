'use strict';
// End-to-end shape tests for the T3 link: the MCP tool contract, duplicate
// question dedupe, the provider matrix text, and the offline queue. No live T3.
// Everything the transport would call is injected: fetch, execFile, spawn.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const approvals = require('../src/approvals');
const config = require('../src/config');
const roostrd = require('../src/roostrd');
const runner = require('../src/runner');
const tasks = require('../src/tasks');
const t3 = require('../src/t3');
const t3mcp = require('../src/t3mcp');
const t3remote = require('../src/t3remote');

const ENV_KEYS = [
  'ROOSTR_T3_REMOTE_HOST', 'ROOSTR_T3_REMOTE_MAP', 'ROOSTR_T3_TRANSPORT',
  'ROOSTR_T3_MCP_URL', 'ROOSTR_T3_MCP_ENVIRONMENT_ID', 'ROOSTR_T3_MCP_TOKEN', 'HOME',
];
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-p6-t3-integration-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

let seq = 0;
function tmpDir(name) {
  const dir = path.join(root, `${name}-${seq++}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function withEnv(fn) {
  const previous = {};
  for (const key of ENV_KEYS) previous[key] = process.env[key];
  for (const key of ENV_KEYS) delete process.env[key];
  t3remote.resetProbe();
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const key of ENV_KEYS) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
      t3remote.resetProbe();
    });
}

function tokenFixture(dir, token = 'secret-token') {
  const file = path.join(dir, 't3-mcp-token');
  fs.writeFileSync(file, `${token}\n`, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}

function fakeFetch(handler) {
  const calls = [];
  const fn = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, init, body });
    const answer = handler(body, calls.length) || {};
    if (answer.reject) throw answer.reject;
    return {
      ok: answer.ok !== false,
      status: answer.status || 200,
      headers: { get: () => null },
      text: async () => (answer.text !== undefined
        ? answer.text
        : JSON.stringify({ jsonrpc: '2.0', id: body.id, result: answer.result === undefined ? {} : answer.result })),
    };
  };
  fn.calls = calls;
  return fn;
}

function io() {
  const streams = {
    out: '',
    err: '',
    stdout: { write: (s) => { streams.out += s; } },
    stderr: { write: (s) => { streams.err += s; } },
  };
  return streams;
}

function fakeExec(responder = () => ({})) {
  const calls = [];
  const fn = (bin, args, options, cb) => {
    calls.push({ bin, args, options });
    const answer = responder(bin, args) || {};
    cb(answer.error || null, answer.stdout || '', answer.stderr || '');
  };
  fn.calls = calls;
  return fn;
}

// ---------------------------------------------------------------------------
// MCP tool contract (closed against the 0.1.12 `tools/list` capture)
// ---------------------------------------------------------------------------

const info = (tokenFile) => ({
  mcpUrl: 'http://mac.local:7777',
  environmentId: 'env-1',
  tokenFile,
});

function orchestrator(handler) {
  return fakeFetch((body, n) => {
    if (body.method === 'initialize') return { result: { protocolVersion: '2025-06-18' } };
    if (body.method === 'notifications/initialized') return { result: {} };
    if (body.method === 'tools/call' && body.params.name === 't3_project_list') {
      return { result: { structuredContent: { projects: [{ id: 'pr-1', workspaceRoot: '/mac/repo' }] } } };
    }
    return handler(body, n) || {};
  });
}

test('mcp launch speaks the real arguments: projectId, modelSelection and message', () => withEnv(async () => {
  const dir = tmpDir('launch');
  const tokenFile = tokenFixture(dir);
  const fetch = orchestrator((body) => {
    if (body.params && body.params.name === 't3_thread_launch') {
      return { result: { structuredContent: { threadId: 'th-1', link: '[w](t3-thread://v2/env/th-1)' } } };
    }
    return {};
  });
  const out = await t3mcp.launch({
    project: '/mac/repo',
    title: 'w-1',
    provider: 'opencode',
    model: 'explabs/x',
    task: 'do it',
    option: ['variant=high'],
  }, { ...info(tokenFile), fetch });

  assert.equal(out.threadId, 'th-1');
  // The linked environment answers with a markdown link; store the bare target.
  assert.equal(out.link, 't3-thread://v2/env/th-1');
  const call = fetch.calls.find((c) => c.body.params && c.body.params.name === 't3_thread_launch');
  assert.deepEqual(call.body.params.arguments, {
    projectId: 'pr-1',
    title: 'w-1',
    message: 'do it',
    modelSelection: { instanceId: 'opencode', model: 'explabs/x', options: [{ id: 'variant', value: 'high' }] },
    environmentId: 'env-1',
  });
  assert.equal(call.body.params.arguments.project, undefined);
  assert.equal(call.body.params.arguments.task, undefined);
}));

test('mcp launch creates a missing project and keeps the refusal text', () => withEnv(async () => {
  const dir = tmpDir('launch-create');
  const tokenFile = tokenFixture(dir);
  const fetch = fakeFetch((body) => {
    if (body.method === 'initialize') return { result: { protocolVersion: '2025-06-18' } };
    if (body.method === 'notifications/initialized') return { result: {} };
    if (body.params && body.params.name === 't3_project_list') return { result: { structuredContent: { projects: [] } } };
    if (body.params && body.params.name === 't3_project_create') {
      return { result: { structuredContent: { id: 'pr-new' } } };
    }
    if (body.params && body.params.name === 't3_thread_launch') {
      return { result: { structuredContent: { threadId: 'th-2' } } };
    }
    return { result: {} };
  });
  await t3mcp.launch({ project: '/mac/new-repo', title: 'w', provider: 'p', task: 't' }, { ...info(tokenFile), fetch });
  const create = fetch.calls.find((c) => c.body.params && c.body.params.name === 't3_project_create');
  assert.deepEqual(create.body.params.arguments, { title: 'new-repo', workspaceRoot: '/mac/new-repo', environmentId: 'env-1' });

  const denying = fakeFetch((body) => {
    if (body.method === 'initialize') return { result: { protocolVersion: '2025-06-18' } };
    if (body.method === 'notifications/initialized') return { result: {} };
    if (body.params && body.params.name === 't3_project_list') return { result: { structuredContent: { projects: [] } } };
    if (body.params && body.params.name === 't3_project_create') {
      return {
        result: {
          content: [{ type: 'text', text: JSON.stringify({ message: 'Changing projects needs a full-access client.' }) }],
          isError: true,
        },
      };
    }
    return { result: {} };
  });
  await assert.rejects(
    t3mcp.launch({ project: '/mac/x', title: 'w', provider: 'p', task: 't' }, { ...info(tokenFile), fetch: denying }),
    /full-access client/,
  );
  // The second launch reuses the first token file; only the fetch differs.
  assert.ok(denying.calls.length > 0);
}));

test('mcp send queues by default and can be steered explicitly', () => withEnv(async () => {
  const dir = tmpDir('send');
  const tokenFile = tokenFixture(dir);
  const fetch = orchestrator((body) => {
    if (body.params && body.params.name === 't3_thread_send') {
      return { result: { structuredContent: { threadId: 'th-1', delivery: 'queued' } } };
    }
    return {};
  });
  await t3mcp.send('th-1', 'approved, continue', { ...info(tokenFile), fetch });
  const call = fetch.calls.find((c) => c.body.params && c.body.params.name === 't3_thread_send');
  assert.deepEqual(call.body.params.arguments, {
    threadId: 'th-1',
    message: 'approved, continue',
    mode: 'queue',
    environmentId: 'env-1',
  });

  await t3mcp.send('th-1', 'steer me', { ...info(tokenFile), mode: 'steer', fetch });
  const steered = fetch.calls.filter((c) => c.body.params && c.body.params.name === 't3_thread_send').pop();
  assert.equal(steered.body.params.arguments.mode, 'steer');
}));

test('mcp read joins item text and ignores the raw envelope', () => withEnv(async () => {
  const dir = tmpDir('read');
  const tokenFile = tokenFixture(dir);
  const fetch = orchestrator((body) => {
    if (body.params && body.params.name === 't3_thread_read') {
      return {
        result: {
          structuredContent: {
            thread: { threadId: 'th-1', status: 'running' },
            items: [
              { position: 4, type: 'assistant_message', text: 'second' },
              { position: 2, type: 'user_message', text: 'first' },
            ],
          },
        },
      };
    }
    return {};
  });
  const text = await t3mcp.read('th-1', { ...info(tokenFile), lines: 20, fetch });
  assert.equal(text, 'user: first\nassistant: second');
  const call = fetch.calls.find((c) => c.body.params && c.body.params.name === 't3_thread_read');
  assert.equal(call.body.params.arguments.limit, 20);
  assert.equal(call.body.params.arguments.lines, undefined);
}));

test('mcp list names allProjects and maps rows; stop is an interrupt with stop', () => withEnv(async () => {
  const dir = tmpDir('list');
  const tokenFile = tokenFixture(dir);
  const fetch = orchestrator((body) => {
    if (body.params && body.params.name === 't3_thread_list') {
      return { result: { structuredContent: { threads: [{ threadId: 'th-1', title: 'w', status: 'waiting', pendingRequestCount: 1 }] } } };
    }
    if (body.params && body.params.name === 't3_thread_interrupt') {
      return { result: { structuredContent: { threadId: 'th-1', status: 'interrupt_requested' } } };
    }
    return {};
  });
  const rows = await t3mcp.list({ ...info(tokenFile), fetch });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].blocked, true);
  assert.equal(rows[0].status, 'working');
  const listCall = fetch.calls.find((c) => c.body.params && c.body.params.name === 't3_thread_list');
  assert.equal(listCall.body.params.arguments.allProjects, true);
  assert.equal(listCall.body.params.arguments.projectId, undefined);

  await t3mcp.stop('th-1', { ...info(tokenFile), fetch });
  const stopCall = fetch.calls.find((c) => c.body.params && c.body.params.name === 't3_thread_interrupt');
  assert.equal(stopCall.body.params.name, 't3_thread_interrupt');
  assert.equal(stopCall.body.params.arguments.stop, true);
}));

test('mcp wait: a failed thread that still reports blocked ends as failed', () => withEnv(async () => {
  const dir = tmpDir('wait-failed');
  const tokenFile = tokenFixture(dir);
  const fetch = orchestrator((body) => {
    if (body.params && body.params.name === 't3_thread_read') {
      return { result: { structuredContent: { thread: { threadId: 'th-1', status: 'failed', pendingRequestCount: 1 } } } };
    }
    return {};
  });
  const out = await t3mcp.wait('th-1', { ...info(tokenFile), timeoutMs: 500, pollMs: 25, fetch });
  assert.equal(out.status, 'failed');
  assert.equal(out.blocked, true);
}));

test('mcp health names the tool count, and a missing token is a clean failure', () => withEnv(async () => {
  const dir = tmpDir('health');
  const tokenFile = tokenFixture(dir);
  const fetch = orchestrator((body) => {
    if (body.params && body.params.name === 't3_thread_list') return {};
    if (body.method === 'tools/list') return { result: { tools: [{ name: 't3_thread_launch' }, { name: 't3_thread_send' }] } };
    return {};
  });
  const health = await t3mcp.health({ ...info(tokenFile), fetch });
  assert.equal(health.ok, true);
  assert.equal(health.tools, 2);

  const missing = await t3mcp.health({ mcpUrl: 'http://x:1', tokenFile: path.join(dir, 'nope') });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /token file missing/);
}));

// ---------------------------------------------------------------------------
// Duplicate questions
// ---------------------------------------------------------------------------

function questionWorker(overrides = {}) {
  return {
    id: 'w-1',
    kind: 't3',
    session: 'mcp:thread-1',
    host: 'mac',
    cwd: '/mac/repo',
    state: 'working',
    ...overrides,
  };
}

function mirror(dir, overrides = {}) {
  return approvals.createApproval({
    agentId: 'w-1',
    action: 'answer T3 question',
    riskClass: 'routine',
    host: 'mac',
    cwd: '/mac/repo',
    context: { kind: 't3-question', summary: 'T3 thread t3-thread://v2/env/th-1', threadId: 'mcp:thread-1' },
    ...overrides,
  }, { dir, now: Date.now() });
}

test('a mirror dedupes by thread id even when the row has no pendingApprovalId', async () => {
  const dir = tmpDir('dedupe');
  const existing = mirror(dir);
  // The registry forgot the id; only the thread join is left.
  const workers = [questionWorker()];
  const updates = [];
  const opts = {
    workers,
    approvalsOptions: { dir },
    updateStatus: (id, patch) => { updates.push(patch); Object.assign(workers[0], patch); },
    statusFn: async () => ({ status: 'waiting', blocked: true }),
  };
  const first = await roostrd.sweepT3Questions(opts);
  assert.deepEqual(first.created, []);
  assert.equal(updates[0].pendingApprovalId, existing.id);
  assert.equal(updates[0].state, 'waiting-approval');

  // Forget it again and sweep twice more: still one approval.
  delete workers[0].pendingApprovalId;
  await roostrd.sweepT3Questions(opts);
  await roostrd.sweepT3Questions(opts);
  assert.equal(approvals.loadApprovals({ dir }).length, 1);
});

test('two rows on one thread share a single mirror', async () => {
  const dir = tmpDir('two-rows');
  const workers = [questionWorker({ id: 'w-1' }), questionWorker({ id: 'w-2' })];
  const res = await roostrd.sweepT3Questions({
    workers,
    approvalsOptions: { dir },
    updateStatus: (id, patch) => Object.assign(workers.find((w) => w.id === id), patch),
    statusFn: async () => ({ status: 'waiting', blocked: true }),
  });
  assert.equal(res.created.length, 1);
  assert.equal(approvals.loadApprovals({ dir }).length, 1);
  const ids = workers.map((w) => w.pendingApprovalId);
  assert.equal(ids[0], ids[1]);
});

test('an unblocked thread expires the mirror even without a pendingApprovalId', async () => {
  const dir = tmpDir('expire');
  const existing = mirror(dir);
  const workers = [questionWorker({ state: 'waiting-approval', hibernated: true })];
  const updates = [];
  const res = await roostrd.sweepT3Questions({
    workers,
    approvalsOptions: { dir },
    updateStatus: (id, patch) => { updates.push(patch); Object.assign(workers[0], patch); },
    statusFn: async () => ({ status: 'working', blocked: false }),
  });
  assert.deepEqual(res.answered, [{ id: 'w-1', approvalId: existing.id }]);
  const stored = approvals.getApproval(existing.id, { dir });
  assert.equal(stored.status, 'answered');
  assert.equal(stored.decidedBy, 't3');
  assert.equal(updates[0].pendingApprovalId, null);
  assert.equal(updates[0].state, 'working');
  assert.equal(updates[0].hibernated, false);
});

test('an unblocked idle row with no mirror is not patched every sweep', async () => {
  const dir = tmpDir('expire-idle');
  const workers = [questionWorker()];
  const updates = [];
  await roostrd.sweepT3Questions({
    workers,
    approvalsOptions: { dir },
    updateStatus: (id, patch) => updates.push(patch),
    statusFn: async () => ({ status: 'working', blocked: false }),
  });
  assert.equal(updates.length, 0);
});

// ---------------------------------------------------------------------------
// Provider matrix
// ---------------------------------------------------------------------------

test('provider text: a disabled provider keeps T3 wording and names Settings', () => {
  const disabled = 'Provider instance "antigravity" is disabled for project 52c9.';
  const parsed = t3.providerError(disabled);
  assert.equal(parsed.provider, 'antigravity');
  assert.match(parsed.text, /Provider instance "antigravity" is disabled/);
  assert.match(parsed.hint, /Settings > Providers/);
  const line = t3.formatProviderError(parsed);
  assert.match(line, /^Provider instance "antigravity" is disabled.*Settings > Providers/);

  const model = t3.providerError('Model nope is not advertised by provider claudeAgent.');
  assert.match(model.hint, /advertises/);
  assert.equal(model.provider, 'claudeAgent');
  assert.equal(model.model, 'nope');

  assert.equal(t3.providerError('some other failure'), null);
  assert.equal(t3.providerError(''), null);
});

test('an opencode run produces no provider error and a disabled one exits 2', () => withEnv(async () => {
  const dir = tmpDir('provider-run');
  const previous = process.env.ROOSTR_STATE_DIR;
  process.env.ROOSTR_STATE_DIR = path.join(dir, 'state');
  try {
    const okExec = fakeExec((bin, args) => {
      if (args.includes('status')) return {};
      if (args.includes('--version')) return { stdout: '0.1.12' };
      return {};
    });
    const spawnWrites = (text) => (bin, args, options) => {
      const logFile = options.stdio[1];
      fs.writeSync(logFile, text);
      return { pid: 1234, on() {}, unref() {} };
    };

    const good = io();
    const goodCode = await runner.main(
      ['--kind', 't3', '--task', 't', '--t3-provider', 'opencode'],
      { ...good, execFile: okExec, spawn: spawnWrites('{"status":"completed"}\n'), samplePidRssKb: async () => null, providerWindowMs: 50 },
    );
    assert.equal(goodCode, 0, good.err);

    const bad = io();
    const badCode = await runner.main(
      ['--kind', 't3', '--task', 't', '--t3-provider', 'antigravity'],
      {
        ...bad,
        execFile: okExec,
        spawn: spawnWrites('Provider instance "antigravity" is disabled for project p1.\n'),
        samplePidRssKb: async () => null,
        providerWindowMs: 400,
      },
    );
    assert.equal(badCode, 2);
    assert.match(bad.err, /Provider instance "antigravity" is disabled/);
    assert.match(bad.err, /Settings > Providers/);
  } finally {
    if (previous === undefined) delete process.env.ROOSTR_STATE_DIR;
    else process.env.ROOSTR_STATE_DIR = previous;
  }
}));

test('capabilities names opencode as the supported path and the provider text', async () => {
  const streams = io();
  const code = await t3.main(['capabilities'], {
    ...streams,
    probe: async () => true,
    manifestPath: path.join(root, 'no-manifest.json'),
    opencodeBinPath: '/nonexistent/opencode',
  });
  assert.equal(code, 0);
  assert.match(streams.out, /Settings > Providers/);
  assert.match(streams.out, /Provider instance "<id>" is disabled/);
  assert.match(streams.out, /opencode through the explabs key is the supported path/);
});

test('watchStart returns the first provider failure and gives up quietly', async () => {
  const dir = tmpDir('watch');
  const file = path.join(dir, 'w.log');
  fs.writeFileSync(file, 'noise\n');
  assert.equal(await runner.watchStart(file, { ms: 120 }), null);
  fs.appendFileSync(file, 'Provider instance "antigravity" is disabled for project p.\n');
  const found = await runner.watchStart(file, { ms: 200 });
  assert.equal(found.provider, 'antigravity');
});

// ---------------------------------------------------------------------------
// Offline queue
// ---------------------------------------------------------------------------

function writeTaskFile(dir) {
  const file = path.join(dir, 'tasks.json');
  const raw = {
    version: 1,
    tasks: [{
      id: 'mac-doc',
      title: 'mac doc',
      kind: 'docs',
      brief: 'b.md',
      report: 'r.md',
      placement: 'mac',
      tool: 't3',
      status: 'pending',
    }],
  };
  raw.approval = { approved: true, hash: require('../src/tasks').planHash(raw) };
  fs.writeFileSync(file, JSON.stringify(raw));
  return file;
}

function fakeCmd() {
  const calls = [];
  const fn = async (file, args, options) => {
    calls.push({ file, args, options });
    return { code: 0, stdout: '', stderr: '', error: null };
  };
  fn.calls = calls;
  return fn;
}

test('a mac task queues offline then dispatches on the next call, never OVH', () => withEnv(async () => {
  const dir = tmpDir('offline');
  const file = writeTaskFile(dir);
  const streams = io();
  const git = fakeCmd();
  const spawned = [];
  let online = false;
  const deps = {
    ...streams,
    config: config.defaultConfig(),
    t3Remote: {
      settings: () => ({ sshHost: 'mac', cwdMap: { '/tmp/local-repo': '/mnt/mac/repo' }, connectTimeoutMs: 2000 }),
      probe: async () => online,
    },
    execFile: git,
    spawnHeadless: async (opts) => { spawned.push(opts); return { id: 'mac-doc', pid: 9 }; },
  };

  const firstCode = await tasks.dispatch(['--file', file, '--root', '/tmp/local-repo/wt', '--json'], deps);
  assert.equal(firstCode, 0);
  assert.equal(spawned.length, 0);
  assert.deepEqual(git.calls, []);
  let doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(doc.tasks[0].status, 'pending');
  let out = JSON.parse(streams.out);
  assert.equal(out.queued, 1);
  assert.equal(out.results[0].reason, 'mac offline');

  online = true;
  streams.out = '';
  const secondCode = await tasks.dispatch(['--file', file, '--root', '/tmp/local-repo/wt', '--json'], deps);
  assert.equal(secondCode, 0);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].placement, 'mac');
  assert.equal(spawned[0].kind, 't3');
  assert.equal(spawned[0].placementReason, 'task is mac-marked');
  assert.equal(spawned[0].remote.sshHost, 'mac');
  // The prompt a mac worker receives carries the mapped checkout, not the OVH one.
  assert.match(spawned[0].task, /You are in \/mnt\/mac\/repo\/wt\/mac-doc\./);
  assert.equal(spawned[0].task.includes('/tmp/local-repo'), false);
  doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(doc.tasks[0].status, 'working');
  out = JSON.parse(streams.out);
  assert.equal(out.dispatched, 1);
}));

test('a queued mac task is not counted as failed', () => withEnv(async () => {
  const dir = tmpDir('offline-mixed');
  const file = writeTaskFile(dir);
  const streams = io();
  const code = await tasks.dispatch(['--file', file, '--root', path.join(dir, 'wt')], {
    ...streams,
    config: config.defaultConfig(),
    t3Remote: { settings: () => ({ sshHost: 'mac', cwdMap: {}, connectTimeoutMs: 2000 }), probe: async () => false },
    execFile: fakeCmd(),
    spawnHeadless: async () => { throw new Error('should not spawn'); },
  });
  assert.equal(code, 0);
  assert.match(streams.out, /queued mac-doc: mac offline/);
}));

// ---------------------------------------------------------------------------
// Token bootstrap
// ---------------------------------------------------------------------------

test('t3 mcp-token performs the pairing exchange and writes a 0600 file', async () => {
  const dir = tmpDir('token');
  const file = path.join(dir, 'nested', 't3-mcp-token');
  const seen = [];
  const fetch = async (url, init) => {
    seen.push({ url, init });
    const respond = (doc, status = 200) => ({
      ok: status < 400,
      status,
      text: async () => JSON.stringify(doc),
    });
    if (url.endsWith('/oauth/mcp/register')) return respond({ client_id: 'client-1' }, 201);
    if (url.endsWith('/oauth/mcp/approval')) return respond({ clientName: 'roostr' });
    if (url.endsWith('/oauth/mcp/decision')) {
      return respond({ redirectTo: 'http://127.0.0.1:9/callback?code=CODE-1' });
    }
    if (url.endsWith('/oauth/mcp/token')) return respond({ access_token: 'AT-1', scope: 'orchestration:read', expires_in: 60 });
    return respond({}, 404);
  };
  const exec = fakeExec((bin, args) => {
    if (args.includes('pairing')) return { stdout: JSON.stringify({ id: 'pair-1', credential: 'ABCD2345EFGH' }) };
    return {};
  });
  const streams = io();
  const code = await t3.mcpTokenCommand(
    ['--url', 'http://127.0.0.1:3773', '--access', 'approval-required', '--ttl', '30d', '--file', file, '--json'],
    { fetch, execFile: exec },
    streams.stdout,
    streams.stderr,
  );
  assert.equal(code, 0, streams.err);
  assert.equal(fs.readFileSync(file, 'utf8').trim(), 'AT-1');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  const decision = JSON.parse(seen.find((s) => s.url.endsWith('/oauth/mcp/decision')).init.body);
  assert.equal(decision.decision._tag, 'pairing-code');
  assert.equal(decision.decision.access, 'approval-required');
  assert.equal(decision.decision.code, 'ABCD2345EFGH');
  const form = seen.find((s) => s.url.endsWith('/oauth/mcp/token')).init.body;
  assert.match(String(form), /grant_type=authorization_code/);
  assert.match(String(form), /code=CODE-1/);
  // The token itself is never printed.
  assert.equal(streams.out.includes('AT-1'), false);
});

test('t3 mcp-token validates access, ttl and the url before any call', async () => {
  const streams = io();
  assert.equal(await t3.mcpTokenCommand(['--access', 'nope', '--url', 'http://x:1'], {}, streams.stdout, streams.stderr), 2);
  assert.match(streams.err, /--access must be one of/);
  streams.err = '';
  assert.equal(await t3.mcpTokenCommand(['--url', 'http://x:1', '--ttl', 'soon'], {}, streams.stdout, streams.stderr), 2);
  assert.match(streams.err, /--ttl must look like/);
  streams.err = '';
  assert.equal(await t3.mcpTokenCommand([], {}, streams.stdout, streams.stderr), 2);
  assert.match(streams.err, /--url is required/);
});

test('t3 mcp-token surfaces a refused decision verbatim', async () => {
  const dir = tmpDir('token-denied');
  const fetch = async (url) => ({
    ok: !url.endsWith('/oauth/mcp/decision'),
    status: url.endsWith('/oauth/mcp/decision') ? 400 : 200,
    text: async () => (url.endsWith('/oauth/mcp/register')
      ? JSON.stringify({ client_id: 'c' })
      : url.endsWith('/oauth/mcp/decision')
        ? JSON.stringify({ message: 'That pairing code cannot grant this access.' })
        : '{}'),
  });
  const exec = fakeExec(() => ({ stdout: JSON.stringify({ id: 'p', credential: 'X' }) }));
  const streams = io();
  const code = await t3.mcpTokenCommand(
    ['--url', 'http://x:1', '--file', path.join(dir, 't')],
    { fetch, execFile: exec },
    streams.stdout,
    streams.stderr,
  );
  assert.equal(code, 2);
  assert.match(streams.err, /cannot grant this access/);
});

test('a mac task leaves out a skill the Mac cannot read instead of failing', () => withEnv(async () => {
  const dir = tmpDir('skill-left-out');
  const file = writeTaskFile(dir);
  const streams = io();
  const spawned = [];
  const skillFile = path.join(dir, 'skills', 'local-only', 'SKILL.md');
  const deps = {
    ...streams,
    config: config.defaultConfig(),
    t3Remote: {
      settings: () => ({ sshHost: 'mac', cwdMap: { '/tmp/local-repo': '/mnt/mac/repo' }, connectTimeoutMs: 2000 }),
      probe: async () => true,
    },
    execFile: fakeCmd(),
    skillsIndex: { skills: [{ name: 'local-only', description: 'doc work for the mac task', tags: ['docs'], bytes: 100, hash: 'h', dir: path.dirname(skillFile) }] },
    spawnHeadless: async (opts) => { spawned.push(opts); return { id: 'mac-doc', pid: 9 }; },
  };
  const code = await tasks.dispatch(['--file', file, '--root', '/tmp/local-repo/wt', '--json'], deps);
  assert.equal(code, 0, streams.err + streams.out);
  assert.equal(spawned.length, 1);
  assert.doesNotMatch(spawned[0].task, /local-only/, 'the unreadable skill is not in the Mac brief');
}));

test('a mac task gets the text of a skill the Mac cannot read, whatever its size', () => withEnv(async () => {
  const dir = tmpDir('skill-inlined');
  const file = writeTaskFile(dir);
  const streams = io();
  const spawned = [];
  const skillDir = path.join(dir, 'skills', 'big-skill');
  fs.mkdirSync(skillDir, { recursive: true });
  const body = `---\nname: big-skill\ndescription: doc work for the mac task\n---\nUNIQUE-SKILL-MARKER\n${'x'.repeat(20000)}`;
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), body);
  const deps = {
    ...streams,
    config: config.defaultConfig(),
    t3Remote: {
      settings: () => ({ sshHost: 'mac', cwdMap: { '/tmp/local-repo': '/mnt/mac/repo' }, connectTimeoutMs: 2000 }),
      probe: async () => true,
    },
    execFile: fakeCmd(),
    skillsIndex: { skills: [{ name: 'big-skill', description: 'doc work for the mac task', tags: ['docs'], bytes: body.length, hash: 'h', dir: skillDir }] },
    spawnHeadless: async (opts) => { spawned.push(opts); return { id: 'mac-doc', pid: 9 }; },
  };
  const code = await tasks.dispatch(['--file', file, '--root', '/tmp/local-repo/wt', '--json'], deps);
  assert.equal(code, 0, streams.err + streams.out);
  assert.equal(spawned.length, 1);
  assert.match(spawned[0].task, /UNIQUE-SKILL-MARKER/, 'the 20 KB skill text travels in the Mac brief');
}));

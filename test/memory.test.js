'use strict';
// Memory wiring: recall into a worker brief, retain a short outcome, and the
// fail-soft spool. Every network call goes to a local http.createServer fake;
// no real MuseSight endpoint, token or private host appears here.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('node:http');

const memory = require('../src/memory');
const memoryStatus = require('../src/memory-status');
const config = require('../src/config');
const tasks = require('../src/tasks');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-memory-'));
test.after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function tempDir(name) {
  return fs.mkdtempSync(path.join(tmpRoot, `${name}-`));
}

// A local fake for the MuseSight HTTP API. Every request is recorded so a test
// can assert the endpoint, payload and count.
function startServer(handler, options = {}) {
  memory.resetBankCache();
  const requests = [];
  const checks = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
    // Existence checks are kept apart so `requests` stays the memory traffic.
    if (req.method === 'GET' && req.url.endsWith('/stats')) {
      checks.push(req.url);
      const status = typeof options.stats === 'function' ? options.stats(req.url) : 200;
      json(res, status, status === 200 ? { total_nodes: 1 } : { detail: 'Bank not found' });
      return;
    }
    requests.push({ method: req.method, url: req.url, body, raw });
    try {
      handler(req, res, requests[requests.length - 1]);
    } catch {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      try { res.end('{"error":"handler"}'); } catch { /* client gone */ }
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, requests, checks, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

function stopServer(server) {
  return new Promise((resolve) => {
    try { server.closeAllConnections(); } catch { /* older Node */ }
    server.close(() => resolve());
  });
}

function json(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

// ---- recall -----------------------------------------------------------------

test('memory recall: builds a Relevant memory block from the fake server', async () => {
  const { server, requests, url } = await startServer((req, res) => {
    json(res, 200, {
      results: [
        { text: 'Use execFile, never a shell', scores: { semantic: 0.9 } },
        { text: 'Use execFile, never a shell', scores: { semantic: 0.9 } },
        { text: 'The wiki lives in docs/wiki', scores: { reranker: 0.8 } },
        { text: 'unrelated filler', scores: { semantic: 0.2, reranker: 0.01 } },
      ],
    });
  });
  try {
    const result = await memory.recall('how do I run commands', {
      url,
      bank: 'roostr',
      env: {},
      config: config.defaultConfig(),
    });
    assert.equal(result.ok, true);
    assert.equal(result.enabled, true);
    assert.match(result.block, /^Relevant memory:\n- Use execFile, never a shell/);
    assert.equal(result.memories.length, 2);
    assert.equal(result.memories[1], 'The wiki lives in docs/wiki');
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].url, '/v1/default/banks/roostr/memories/recall');
    assert.deepEqual(requests[0].body, {
      query: 'how do I run commands',
      budget: 'low',
      max_tokens: 1000,
      prefer_observations: true,
      include: { entities: null },
    });
  } finally {
    await stopServer(server);
  }
});

test('memory recall: at most 5 memories and at most 1,200 chars', async () => {
  const long = 'x'.repeat(500);
  const { server, url } = await startServer((req, res) => {
    json(res, 200, {
      results: Array.from({ length: 8 }, (_, i) => ({ text: `${i}-${long}` })),
    });
  });
  try {
    const result = await memory.recall('anything', { url, bank: 'roostr', env: {}, config: config.defaultConfig() });
    assert.equal(result.ok, true);
    assert.ok(result.memories.length <= 5, `got ${result.memories.length}`);
    const total = result.memories.reduce((sum, m) => sum + m.length, 0);
    assert.ok(total <= 1200, `total ${total} exceeds 1200`);
  } finally {
    await stopServer(server);
  }
});

test('memory recall: a timeout yields no block and an error, never a throw', async () => {
  const { server, url } = await startServer((req, res) => {
    setTimeout(() => {
      try { json(res, 200, { results: [{ text: 'late' }] }); } catch { /* aborted */ }
    }, 300);
  });
  try {
    const result = await memory.recall('slow query', {
      url,
      bank: 'roostr',
      env: {},
      config: config.defaultConfig(),
      recallTimeoutMs: 40,
    });
    assert.equal(result.ok, false);
    assert.equal(result.block, null);
    assert.match(result.error, /timed out/);
  } finally {
    await stopServer(server);
  }
});

test('memory recall: a 5xx yields no block and an error', async () => {
  const { server, url } = await startServer((req, res) => {
    json(res, 503, { error: 'down' });
  });
  try {
    const result = await memory.recall('anything', { url, bank: 'roostr', env: {}, config: config.defaultConfig() });
    assert.equal(result.ok, false);
    assert.equal(result.block, null);
    assert.match(result.error, /HTTP 503/);
  } finally {
    await stopServer(server);
  }
});

test('memory recall: no URL means disabled and no request', async () => {
  const { server, requests, url } = await startServer((req, res) => json(res, 200, { results: [] }));
  try {
    const result = await memory.recall('anything', { env: {}, config: config.defaultConfig() });
    assert.equal(result.enabled, false);
    assert.equal(result.block, null);
    assert.equal(requests.length, 0);
    // An explicit URL turns it on even when the config default is off.
    const on = await memory.recall('anything', { url, bank: 'roostr', env: {}, config: config.defaultConfig() });
    assert.equal(on.enabled, true);
    assert.equal(requests.length, 1);
  } finally {
    await stopServer(server);
  }
});

// ---- retain and the spool ---------------------------------------------------

test('memory retain: posts the short summary to the project bank', async () => {
  const { server, requests, url } = await startServer((req, res) => json(res, 200, { success: true, items_count: 1 }));
  const spoolFile = path.join(tempDir('spool'), 'memory-spool.jsonl');
  try {
    const result = await memory.retain('t1 | kind=feature | outcome=done', {
      url,
      bank: 'roostr',
      tags: ['task:t1', 'outcome:done'],
      env: {},
      config: config.defaultConfig(),
      spoolFile,
    });
    assert.equal(result.ok, true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, '/v1/default/banks/roostr/memories');
    assert.deepEqual(requests[0].body, {
      items: [{ content: 't1 | kind=feature | outcome=done', tags: ['task:t1', 'outcome:done'] }],
      async: true,
    });
    assert.equal(fs.existsSync(spoolFile), false);
  } finally {
    await stopServer(server);
  }
});

test('memory retain: a failure spools locally for the next retain', async () => {
  const { server, url } = await startServer((req, res) => json(res, 500, { error: 'down' }));
  const spoolFile = path.join(tempDir('spool'), 'memory-spool.jsonl');
  try {
    const result = await memory.retain('t2 | outcome=done', {
      url,
      bank: 'roostr',
      tags: ['task:t2'],
      env: {},
      config: config.defaultConfig(),
      spoolFile,
    });
    assert.equal(result.ok, false);
    assert.equal(result.spooled, true);
    const lines = fs.readFileSync(spoolFile, 'utf8').trim().split('\n');
    assert.equal(lines.length, 1);
    const entry = JSON.parse(lines[0]);
    assert.equal(entry.content, 't2 | outcome=done');
    assert.equal(entry.bank, 'roostr');
    assert.deepEqual(entry.tags, ['task:t2']);
  } finally {
    await stopServer(server);
  }
});

test('memory retain: replays the spool before the next write and clears it', async () => {
  const { server, requests, url } = await startServer((req, res) => json(res, 200, { success: true }));
  const spoolFile = path.join(tempDir('spool'), 'memory-spool.jsonl');
  try {
    fs.writeFileSync(spoolFile, `${JSON.stringify({ at: '2026-12-05T00:00:00.000Z', bank: 'roostr', content: 'old spooled fact', tags: ['task:old'] })}\n`);
    const result = await memory.retain('t3 | outcome=done', {
      url,
      bank: 'roostr',
      tags: ['task:t3'],
      env: {},
      config: config.defaultConfig(),
      spoolFile,
    });
    assert.equal(result.ok, true);
    assert.equal(result.replayed, 1);
    assert.equal(requests.length, 2);
    assert.equal(requests[0].body.items[0].content, 'old spooled fact');
    assert.equal(requests[1].body.items[0].content, 't3 | outcome=done');
    assert.equal(fs.existsSync(spoolFile), false);
  } finally {
    await stopServer(server);
  }
});

// ---- config -----------------------------------------------------------------

test('config memory: off until a URL is configured', () => {
  const off = config.normalize({}).config.memory;
  assert.equal(off.enabled, false);
  assert.equal(off.url, '');

  const on = config.normalize({ memory: { url: 'http://127.0.0.1:9999' } }).config.memory;
  assert.equal(on.enabled, true);
  assert.equal(on.url, 'http://127.0.0.1:9999');

  const forcedOff = config.normalize({ memory: { url: 'http://127.0.0.1:9999', enabled: false } }).config.memory;
  assert.equal(forcedOff.enabled, false);

  const badUrl = config.normalize({ memory: { url: 'not-a-url' } });
  assert.equal(badUrl.config.memory.enabled, false);
  assert.ok(badUrl.warnings.some((w) => /memory\.url/.test(w)));
});

// ---- prompt and outcome wiring ---------------------------------------------

test('buildTaskPrompt: adds the Repo wiki pointer and the memory block', () => {
  const dir = tempDir('prompt');
  fs.mkdirSync(path.join(dir, 'docs', 'wiki'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs', 'wiki', 'index.md'), '# wiki\n');
  const task = {
    title: 'do the thing',
    kind: 'feature',
    brief: 'docs/brief.md',
    report: 'docs/report.md',
  };
  const withWiring = tasks.buildTaskPrompt(task, dir, [], { memory: 'Relevant memory:\n- use execFile' });
  assert.match(withWiring, new RegExp(`Repo wiki: ${path.join(dir, 'docs', 'wiki', 'index.md')}`));
  assert.match(withWiring, /Relevant memory:\n- use execFile/);

  const noWiki = tempDir('prompt-empty');
  const plain = tasks.buildTaskPrompt(task, noWiki, []);
  assert.doesNotMatch(plain, /Repo wiki:/);
  assert.doesNotMatch(plain, /Relevant memory:/);
});

function reportDir(name, body, rel = 'docs/orchestration/reports/r.md') {
  const dir = tempDir(name);
  fs.mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), body);
  return dir;
}

function retainStub() {
  const calls = [];
  return {
    calls,
    repoBank: (root, prefix) => `${prefix}roostr`,
    retain: async (text, opts) => { calls.push({ text, opts }); return { ok: true }; },
  };
}

const OUTCOME_TASK = {
  id: 't9', kind: 'feature', model: 'model-a', effort: 'medium',
  report: 'docs/orchestration/reports/r.md',
};

test('retainTaskOutcome: a done task retains only its Memory bullets', async () => {
  const dir = reportDir('outcome', [
    '# Result', '', '```md', '## Memory', '- an example, not memory', '```', '',
    '## Memory', '- use execFile', '- tests need the isolate', '  preload', '- third', '- fourth', '',
    '## Next', '- not memory', '',
  ].join('\n'));
  const stub = retainStub();
  const result = await tasks.retainTaskOutcome(OUTCOME_TASK, 'done', { repoRoot: dir, memory: stub, config: config.defaultConfig(), env: {} });
  assert.equal(result.ok, true);
  assert.equal(stub.calls[0].text, 't9 (feature): use execFile; tests need the isolate preload; third');
  assert.equal(stub.calls[0].opts.bank, 'coding-agent::roostr');

  // A pending (rejected) task is not retained.
  const skipped = await tasks.retainTaskOutcome(OUTCOME_TASK, 'pending', { repoRoot: dir, memory: stub });
  assert.equal(skipped.skipped, true);
  assert.equal(stub.calls.length, 1);
});

test('retainTaskOutcome: a done task without a Memory section retains nothing', async () => {
  const dir = reportDir('quiet', '# Result\n\nAll tests pass.\n\n```\n## Memory\n- fenced\n```\n');
  const stub = retainStub();
  const result = await tasks.retainTaskOutcome(OUTCOME_TASK, 'done', { repoRoot: dir, memory: stub });
  assert.equal(result.skipped, true);
  assert.equal(stub.calls.length, 0);
});

test('retainTaskOutcome: a block always retains the reason and the report head', async () => {
  const dir = reportDir('blocked', '# Result\n\nStuck on the gate.\n');
  const stub = retainStub();
  await tasks.retainTaskOutcome(OUTCOME_TASK, 'blocked', { repoRoot: dir, memory: stub, reason: 'owns gate failed', config: config.defaultConfig(), env: {} });
  assert.equal(stub.calls[0].text, 't9 (feature): blocked: owns gate failed. Report: # Result Stuck on the gate.');
});

test('retainTaskOutcome: the worktree report is read before the merged copy', async () => {
  const dir = reportDir('unmerged', '## Memory\n- stale root copy\n');
  const worktree = path.join(dir, '.worktrees', 't9');
  fs.mkdirSync(path.join(worktree, 'docs', 'orchestration', 'reports'), { recursive: true });
  fs.writeFileSync(path.join(worktree, OUTCOME_TASK.report), '## Memory\n- from the worktree\n');
  const stub = retainStub();
  await tasks.retainTaskOutcome(OUTCOME_TASK, 'done', { repoRoot: dir, memory: stub });
  assert.match(stub.calls[0].text, /from the worktree/);
});

test('retainTaskOutcome: the exact tag list, with and without hostTag', async () => {
  const dir = reportDir('tags', '## Memory\n- a fact\n');
  const stub = retainStub();
  const base = [
    `project:${path.basename(dir)}`, 'agent:roostr', 'source:roostr-dispatch',
    'task:t9', 'kind:feature', 'outcome:done', 'model:model-a',
  ];
  await tasks.retainTaskOutcome(OUTCOME_TASK, 'done', { repoRoot: dir, memory: stub, config: config.defaultConfig(), env: {} });
  assert.deepEqual(stub.calls[0].opts.tags, base);
  const tagged = config.normalize({ memory: { hostTag: true } }).config;
  await tasks.retainTaskOutcome(OUTCOME_TASK, 'done', { repoRoot: dir, memory: stub, config: tagged, env: {} });
  assert.deepEqual(stub.calls[1].opts.tags, [...base, `host:${os.hostname()}`]);
});

test('retainTaskOutcome: an explicit memory.bank wins, and an empty prefix is the bare name', async () => {
  const dir = reportDir('bank', '## Memory\n- a fact\n');
  const stub = retainStub();
  await tasks.retainTaskOutcome(OUTCOME_TASK, 'done', { repoRoot: dir, memory: stub, config: config.normalize({ memory: { bank: 'chosen' } }).config, env: {} });
  await tasks.retainTaskOutcome(OUTCOME_TASK, 'done', { repoRoot: dir, memory: stub, config: config.normalize({ memory: { bankPrefix: '' } }).config, env: {} });
  assert.deepEqual(stub.calls.map((c) => c.opts.bank), ['chosen', 'roostr']);
});

test('retainTaskOutcome: a missing bank leaves one ledger note per process', async () => {
  const dir = reportDir('missing', '## Memory\n- a fact\n');
  const notes = [];
  const stub = { retain: async () => ({ ok: false, dropped: true, missingBank: 'coding-agent::noted-once' }) };
  const deps = { repoRoot: dir, memory: stub, ledgerAppend: (n) => notes.push(n) };
  await tasks.retainTaskOutcome(OUTCOME_TASK, 'done', deps);
  await tasks.retainTaskOutcome(OUTCOME_TASK, 'done', deps);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].event, 'memory_retain');
  assert.match(notes[0].reason, /create it with PUT \/v1\/default\/banks\/coding-agent%3A%3Anoted-once/);
});

test('repoBank: the repo name with the prefix, from the root, a subdirectory and a worktree', () => {
  const repo = path.join(tempDir('bankname'), 'myrepo');
  const worktree = path.join(repo, '.worktrees', 'wu-x');
  fs.mkdirSync(path.join(repo, '.git', 'worktrees', 'wu-x'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'src', 'deep'), { recursive: true });
  fs.mkdirSync(worktree, { recursive: true });
  fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(repo, '.git', 'worktrees', 'wu-x')}\n`);
  assert.equal(memory.repoBank(repo), 'coding-agent::myrepo');
  assert.equal(memory.repoBank(path.join(repo, 'src', 'deep')), 'coding-agent::myrepo');
  assert.equal(memory.repoBank(worktree), 'coding-agent::myrepo');
  assert.equal(memory.repoBank(repo, ''), 'myrepo');
  assert.equal(memory.repoBank(repo, 'x:'), 'x:myrepo');
});

test('config memory: bankPrefix is validated and the recall budget defaults to 4 s', () => {
  assert.equal(config.defaultConfig().memory.recallTimeoutMs, 4000);
  assert.equal(config.defaultConfig().memory.bankPrefix, 'coding-agent::');
  for (const bad of ['has space', 'x'.repeat(41), 7]) {
    const out = config.normalize({ memory: { bankPrefix: bad } });
    assert.equal(out.config.memory.bankPrefix, 'coding-agent::');
    assert.ok(out.warnings.some((w) => /bankPrefix/.test(w)));
  }
});

// ---- missing banks and the bounded spool ------------------------------------

function memoryOpts(url, extra = {}) {
  return {
    url, bank: 'b', env: {}, config: config.defaultConfig(),
    spoolFile: path.join(tempDir('spool'), 'memory-spool.jsonl'), ...extra,
  };
}

function spoolLines(entries) {
  return `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`;
}

test('memory: a missing bank gets no recall, no write and no spool line', async () => {
  const { server, requests, url } = await startServer((req, res) => json(res, 200, { success: true }), { stats: () => 404 });
  try {
    const opts = memoryOpts(url);
    const recalled = await memory.recall('anything', opts);
    assert.equal(recalled.block, null);
    assert.equal(recalled.error, 'bank b does not exist');
    const retained = await memory.retain('a fact', opts);
    assert.equal(retained.dropped, true);
    assert.equal(retained.spooled, false);
    assert.equal(requests.length, 0);
    assert.equal(fs.existsSync(opts.spoolFile), false);
  } finally {
    await stopServer(server);
  }
});

test('memory: with the server down the entry is spooled', async () => {
  const { server, url } = await startServer((req, res) => json(res, 200, {}));
  await stopServer(server);
  const opts = memoryOpts(url);
  const result = await memory.retain('a fact', opts);
  assert.equal(result.spooled, true);
  assert.equal(memory.readSpool(opts.spoolFile).length, 1);
});

test('memory: the existence answer is cached, then expires', async () => {
  let status = 404;
  const { server, checks, url } = await startServer((req, res) => json(res, 200, {}), { stats: () => status });
  try {
    let clock = Date.parse('2026-12-05T00:00:00Z');
    const opts = memoryOpts(url, { now: () => clock });
    assert.equal(await memory.bankExists('b', opts), false);
    status = 200;
    assert.equal(await memory.bankExists('b', opts), false);
    clock += memory.BANK_TTL_MS.missing;
    assert.equal(await memory.bankExists('b', opts), true);
    clock += memory.BANK_TTL_MS.present - 1;
    assert.equal(await memory.bankExists('b', opts), true);
    assert.equal(checks.length, 2);
    clock += 1;
    await memory.bankExists('b', opts);
    assert.equal(checks.length, 3);
  } finally {
    await stopServer(server);
  }
});

test('memory replay: capped per call, and missing banks are dropped', async () => {
  const { server, requests, url } = await startServer(
    (req, res) => json(res, 200, { success: true }),
    { stats: (u) => (u.includes('/gone/') ? 404 : 200) },
  );
  try {
    const opts = memoryOpts(url);
    const at = new Date().toISOString();
    const entries = [{ at, bank: 'gone', content: 'orphan' }];
    for (let i = 0; i < 25; i += 1) entries.push({ at, bank: 'b', content: `old ${i}` });
    fs.writeFileSync(opts.spoolFile, spoolLines(entries));
    const result = await memory.retain('live', opts);
    assert.equal(result.replay.attempted, memory.SPOOL.replayMax);
    assert.equal(result.replay.droppedMissing, 1);
    assert.equal(result.replayed, 19);
    assert.equal(requests.length, 20);
    assert.equal(memory.readSpool(opts.spoolFile).length, 6);
  } finally {
    await stopServer(server);
  }
});

test('memory replay: stops at the first failure of a server that is down', async () => {
  const { server, requests, url } = await startServer((req, res) => json(res, 503, { error: 'down' }));
  try {
    const opts = memoryOpts(url);
    const at = new Date().toISOString();
    fs.writeFileSync(opts.spoolFile, spoolLines([1, 2, 3].map((i) => ({ at, bank: 'b', content: `old ${i}` }))));
    const result = await memory.retain('live', opts);
    assert.equal(result.replay.attempted, 1);
    assert.equal(requests.length, 2);
    assert.equal(memory.readSpool(opts.spoolFile).length, 4);
  } finally {
    await stopServer(server);
  }
});

test('memory spool: age and size limits drop the right entries', () => {
  const at = Date.parse('2026-12-05T00:00:00Z');
  const stamp = (ms) => new Date(ms).toISOString();
  const old = { at: stamp(at - memory.SPOOL.maxAgeMs - 1), content: 'expired' };
  const many = Array.from({ length: memory.SPOOL.maxLines + 3 }, (_, i) => ({ at: stamp(at), content: `n${i}` }));
  const out = memory.boundSpool([old, ...many], at);
  assert.equal(out.droppedOld, 1);
  assert.equal(out.droppedOverflow, 3);
  assert.equal(out.kept.length, memory.SPOOL.maxLines);
  assert.equal(out.kept[0].content, 'n3');
});

test('recallQueryFor: title plus the first brief line, else the title, capped', () => {
  const dir = tempDir('query');
  fs.writeFileSync(path.join(dir, 'b.md'), '\n# Fix the spool bounds\n\nbody\n');
  assert.equal(tasks.recallQueryFor({ title: 'spool', kind: 'bug', brief: 'b.md' }, dir), 'spool Fix the spool bounds');
  assert.equal(tasks.recallQueryFor({ title: 'spool', kind: 'bug', brief: 'nope.md' }, dir), 'spool');
  assert.equal(tasks.recallQueryFor({ title: 'x'.repeat(400) }, dir).length, 300);
});

test('buildTaskPrompt: asks for a Memory section only while memory is on', () => {
  const task = { title: 'do', brief: 'b.md', report: 'r.md' };
  const dir = tempDir('hint');
  assert.match(tasks.buildTaskPrompt(task, dir, [], { memoryHint: true }), /add a "## Memory" section to your report with at most 3 bullets/);
  assert.doesNotMatch(tasks.buildTaskPrompt(task, dir, []), /## Memory/);
});

test('reviewTask: accepts a task and retains the done outcome', async () => {
  const dir = tempDir('review');
  fs.mkdirSync(path.join(dir, 'docs', 'orchestration', 'reports'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'docs', 'orchestration', 'reports', 'r.md'), 'Shipped.\n\n## Memory\n- keep the gate\n');
  const file = path.join(dir, 'docs', 'orchestration', 'tasks.json');
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    tasks: [{
      id: 't7', title: 'x', kind: 'docs', brief: 'b.md',
      report: 'docs/orchestration/reports/r.md',
      status: 'working', model: 'model-b', effort: 'low', runId: 'run-7',
    }],
  }, null, 2));
  const calls = [];
  const stub = {
    repoBank: () => 'roostr',
    retain: async (text, opts) => { calls.push({ text, opts }); return { ok: true }; },
  };
  const code = await tasks.acceptTask(['t7', '--file', file], {
    file,
    cwd: dir,
    keeper: false,
    env: {},
    memory: stub,
    ledgerAppend: () => {},
    // Accept needs this task's pass at the branch tip the stub reports.
    execFile: async () => ({ code: 0, stdout: `${'a'.repeat(40)}\n`, stderr: '' }),
    readLedger: () => [{ event: 'verify', runId: 'run-7', task: 't7', result: 'pass', verifiedSha: 'a'.repeat(40) }],
    stdout: { write: () => {} },
    stderr: { write: () => {} },
  });
  assert.equal(code, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].text, 't7 (docs): keep the gate');
});

test('dispatch: the worker prompt carries wiki and memory, and a recall error is noted', async () => {
  const dir = tempDir('dispatch');
  const orchestration = path.join(dir, 'docs', 'orchestration');
  fs.mkdirSync(orchestration, { recursive: true });
  const file = path.join(orchestration, 'tasks.json');
  const raw = {
    version: 1,
    plan: 'plan',
    tasks: [{
      id: 't1', title: 'task one', kind: 'docs',
      brief: 'docs/brief.md', report: 'docs/report.md',
      status: 'pending', depends_on: [],
    }],
  };
  raw.approval = { approved: true, by: 'test', at: new Date().toISOString(), hash: tasks.planHash(raw) };
  fs.writeFileSync(file, JSON.stringify(raw, null, 2));

  // The stub execFile never creates the worktree, so pre-create it with a wiki.
  const worktree = path.join(dir, '.worktrees', 't1');
  fs.mkdirSync(path.join(worktree, 'docs', 'wiki'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'docs', 'wiki', 'index.md'), '# wiki\n');

  const captured = [];
  const retained = [];
  const memoryStub = {
    repoBank: () => 'roostr',
    recall: async () => ({ ok: true, enabled: true, block: 'Relevant memory:\n- learned earlier', memories: ['learned earlier'] }),
    retain: async (text, opts) => { retained.push({ text, opts }); return { ok: true }; },
  };
  const ledgerFile = path.join(dir, 'ledger.jsonl');
  const code = await tasks.dispatch(['--file', file, '--force'], {
    cwd: dir,
    file,
    ledgerFile,
    memory: memoryStub,
    config: config.defaultConfig(),
    skillsIndex: null,
    drawName: () => null,
    stdout: { write: () => {} },
    stderr: { write: () => {} },
    execFile: async () => ({ code: 0, stdout: '', stderr: '', error: null }),
    spawnHeadless: async (opts) => { captured.push(opts); return { id: opts.id, pid: 1 }; },
  });
  assert.equal(code, 0);
  assert.equal(captured.length, 1);
  assert.match(captured[0].task, /Repo wiki: /);
  assert.match(captured[0].task, /Relevant memory:\n- learned earlier/);

  // A recall failure yields no block and a ledger note, never a failed dispatch.
  fs.rmSync(ledgerFile, { force: true });
  const raw2 = JSON.parse(fs.readFileSync(file, 'utf8'));
  raw2.tasks[0].status = 'pending';
  fs.writeFileSync(file, JSON.stringify(raw2, null, 2));
  const failing = {
    repoBank: () => 'roostr',
    recall: async () => ({ ok: false, enabled: true, block: null, error: 'HTTP 503' }),
  };
  const code2 = await tasks.dispatch(['--file', file, '--force'], {
    cwd: dir,
    file,
    ledgerFile,
    memory: failing,
    config: config.defaultConfig(),
    skillsIndex: null,
    drawName: () => null,
    stdout: { write: () => {} },
    stderr: { write: () => {} },
    execFile: async () => ({ code: 0, stdout: '', stderr: '', error: null }),
    spawnHeadless: async (opts) => { captured.push(opts); return { id: opts.id, pid: 2 }; },
  });
  assert.equal(code2, 0);
  assert.doesNotMatch(captured[1].task, /Relevant memory:/);
  const notes = fs.readFileSync(ledgerFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(notes.some((n) => n.event === 'memory_recall' && n.result === 'skip' && /HTTP 503/.test(n.reason)));
});

// ---- roostr memory status ----------------------------------------------------

async function runStatus(deps) {
  let out = '';
  const code = await memoryStatus.main(['status', '--json'], { ...deps, stdout: { write: (t) => { out += t; } } });
  return { code, report: JSON.parse(out) };
}

test('memory status: off exits 0 and says why', async () => {
  const { code, report } = await runStatus({ config: config.defaultConfig(), env: {}, spoolFile: path.join(tempDir('status'), 's.jsonl'), ledgerFile: path.join(tempDir('status'), 'l.jsonl') });
  assert.equal(code, 0);
  assert.equal(report.enabled, false);
  assert.match(report.reason, /no URL/);
});

test('memory status: healthy exits 0, shows the host only, the spool and the notes', async () => {
  const { server, url } = await startServer((req, res) => json(res, 200, { results: [{ text: 'a fact' }] }));
  try {
    const dir = tempDir('status-ok');
    const spoolFile = path.join(dir, 's.jsonl');
    const ledgerFile = path.join(dir, 'l.jsonl');
    const now = Date.parse('2026-12-05T12:00:00Z');
    fs.writeFileSync(spoolFile, `${JSON.stringify({ at: '2026-12-05T10:00:00Z', bank: 'b', content: 'x' })}\n`);
    fs.writeFileSync(ledgerFile, [
      { at: '2026-12-04T00:00:00Z', event: 'memory_recall' },
      { at: '2026-11-01T00:00:00Z', event: 'memory_recall' },
      { at: '2026-12-03T00:00:00Z', event: 'memory_retain' },
    ].map((e) => JSON.stringify(e)).join('\n'));
    const { code, report } = await runStatus({
      config: config.normalize({ memory: { url: `${url}/base`, token: 'secret-token', bank: 'b' } }).config,
      env: {}, spoolFile, ledgerFile, now: () => now,
    });
    assert.equal(report.host, new URL(url).host);
    assert.doesNotMatch(JSON.stringify(report), /secret-token|\/base/);
    assert.deepEqual(report.spool, { lines: 1, oldestAgeSeconds: 7200 });
    assert.deepEqual(report.notes7d, { memory_recall: 1, memory_retain: 1 });
    assert.equal(report.exists, true);
    assert.equal(code, 0);
  } finally {
    await stopServer(server);
  }
});

test('memory status: a missing bank or an unreachable server exits 1', async () => {
  const { server, requests, url } = await startServer((req, res) => json(res, 200, { results: [] }), { stats: () => 404 });
  const cfg = config.normalize({ memory: { url, bank: 'b' } }).config;
  const deps = () => ({ config: cfg, env: {}, spoolFile: path.join(tempDir('status-bad'), 's.jsonl'), ledgerFile: path.join(tempDir('status-bad'), 'l.jsonl') });
  try {
    const missing = await runStatus(deps());
    assert.equal(missing.code, 1);
    assert.equal(missing.report.exists, false);
    assert.equal(requests.length, 0);
  } finally {
    await stopServer(server);
  }
  memory.resetBankCache();
  const down = await runStatus(deps());
  assert.equal(down.code, 1);
  assert.equal(down.report.exists, null);
});

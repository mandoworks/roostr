'use strict';

// pkg-p2-spawn-drawer-and-advisor
//
// Covers the empirical recommendation + spawn bridge
// (dashboard/src/registry-bridge.js), its HTTP wiring in dashboard/src/app.js,
// and the TUI [S spawn] drawer state machine in src/board/views.js.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const bridge = require('../dashboard/src/registry-bridge');
const views = require('../src/board/views');
const governor = require('../src/governor');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('spawn/recommend bridge', () => {
  it('recommend() returns the advisor pick plus the picker menus', () => {
    const rec = bridge.recommend('fix the readme typos', 'docs', { t3Available: false, config: { defaultTool: 'claude', models: { fast: 'fast-model' }, taskKinds: {}, roles: {}, disabledModels: [] } });
    assert.equal(rec.ok, true);
    assert.equal(rec.kind, 'docs');
    assert.ok(rec.recommended && typeof rec.recommended === 'object');
    assert.equal(rec.recommended.host, 'ovh');
    assert.ok(['low', 'medium', 'high', 'xhigh'].includes(rec.recommended.effort));
    assert.deepEqual(rec.choices.tools, ['opencode', 'claude', 'kilo', 'agy']);
    assert.ok(rec.choices.efforts.includes('xhigh'));
    assert.ok(rec.choices.modelsByTool && typeof rec.choices.modelsByTool === 'object');
    assert.ok(Array.isArray(rec.choices.modelsByTool.opencode));
  });

  it('recommend() surfaces recorded pass rate and cost when the advisor has runs', () => {
    const fakeAdvisor = {
      recommend: () => ({
        kind: 'feature',
        recommendedTool: 'agy',
        recommendedModel: 'gemini-4-hydrogen-medium',
        recommendedEffort: 'medium',
        recommendedTier: 'balanced',
        rationale: 'balanced default',
        empirical: { tasks: 12, passRate: 88, avgCost: 0.14, bestModel: 'gemini-4-hydrogen-medium' },
        modelStats: { configured: { model: 'gemini-4-hydrogen-medium', count: 12, passRate: 88, avgCost: 0.14 } },
      }),
    };
    const rec = bridge.recommend('do the thing', 'feature', { t3Available: false, advisor: fakeAdvisor });
    assert.equal(rec.recommended.tool, 'agy');
    assert.equal(rec.recommended.passRate, 88);
    assert.equal(rec.recommended.avgCostUsd, 0.14);
  });

  it('canSpawn() defers to governor.canSpawn and reports the refusal', () => {
    const dir = tmpDir('roostr-spawn-');
    const gate = bridge.canSpawn(dir, { placement: 'ovh', host: 'ovh' }, {
      governor: { canSpawn: () => ({ allowed: false, reason: 'swap pressure threshold exceeded', fallback: 'headless' }) },
    });
    assert.equal(gate.allowed, false);
    assert.equal(gate.fallback, 'headless');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('canSpawn() needs a reason for a mac placement', () => {
    const dir = tmpDir('roostr-spawn-');
    const gate = bridge.canSpawn(dir, { placement: 'mac', host: 'mac' }, { governor });
    assert.equal(gate.allowed, false);
    assert.match(gate.reason, /reason/i);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('spawnWorker() validates the pick, runs headless, and returns the registered row', async () => {
    const dir = tmpDir('roostr-spawn-');
    const registryPath = path.join(dir, 'registry.json');
    const ledgerCalls = [];
    const spawnCalls = [];
    const deps = {
      governor: { canSpawn: () => ({ allowed: true }) },
      spawnHeadless: async (opts) => {
        spawnCalls.push(opts);
        fs.writeFileSync(registryPath, JSON.stringify({
          schema: 1,
          workers: [{ id: 'w_stub', pid: 4242, command: 'opencode run x', logFile: path.join(dir, 'logs', 'w_stub.log'), state: 'working', host: 'ovh', mode: 'headless' }],
        }));
        return { id: 'w_stub', pid: 4242, command: 'opencode run x', logFile: path.join(dir, 'logs', 'w_stub.log'), state: 'working' };
      },
      ledger: { spawn: (opts) => { ledgerCalls.push(opts); } },
    };
    const res = await bridge.spawnWorker(dir, {
      task: 'ship the feature',
      kind: 'feature',
      tool: 'agy',
      model: 'gemini-4-hydrogen-medium',
      effort: 'medium',
      host: 'ovh',
      owner: 'martin',
    }, deps);

    assert.equal(res.ok, true);
    assert.equal(res.worker.id, 'w_stub');
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].kind, 'agy');
    assert.equal(spawnCalls[0].task, 'ship the feature');
    assert.equal(spawnCalls[0].placement, 'ovh');
    assert.equal(spawnCalls[0].registryFile, registryPath);
    assert.equal(ledgerCalls.length, 1);
    assert.equal(ledgerCalls[0].paneId, 'w_stub');
    assert.equal(ledgerCalls[0].effort, 'medium');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('spawnWorker() constrains cwd to the allowed roots', async () => {
    const inside = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-root-'));
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-out-'));
    try {
      let seen = null;
      const ok = await bridge.spawnWorker(inside, {
        task: 'x', tool: 'agy', cwd: inside,
      }, {
        allowedRoots: [inside],
        governor: { canSpawn: () => ({ allowed: true }) },
        spawnHeadless: async (opts) => { seen = opts; return { id: 'r1', pid: 1, state: 'working' }; },
      });
      assert.equal(ok.ok, true, ok.error);
      assert.equal(seen.cwd, fs.realpathSync(inside));

      const bad = await bridge.spawnWorker(inside, {
        task: 'x', tool: 'agy', cwd: outside,
      }, { allowedRoots: [inside], governor: { canSpawn: () => ({ allowed: true }) } });
      assert.equal(bad.status, 400);
      assert.match(bad.error, /outside the allowed roots/);
    } finally {
      fs.rmSync(inside, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('spawnWorker() refuses a bad pick and a governor refusal', async () => {
    const dir = tmpDir('roostr-spawn-');
    const noTask = await bridge.spawnWorker(dir, { tool: 'agy' }, {});
    assert.equal(noTask.ok, false);
    assert.equal(noTask.status, 400);

    const badTool = await bridge.spawnWorker(dir, { task: 'x', tool: 'rm' }, {});
    assert.equal(badTool.ok, false);
    assert.match(badTool.error, /disallowed tool/);

    const macNoReason = await bridge.spawnWorker(dir, { task: 'x', tool: 'agy', host: 'mac' }, {});
    assert.equal(macNoReason.ok, false);
    assert.match(macNoReason.error, /macReason/);

    const refused = await bridge.spawnWorker(dir, { task: 'x', tool: 'agy' }, {
      governor: { canSpawn: () => ({ allowed: false, reason: 'swap pressure threshold exceeded', fallback: 'headless' }) },
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 429);
    assert.match(refused.error, /swap/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('spawn drawer (TUI views)', () => {
  const recommendation = {
    recommendedTool: 'agy',
    recommendedModel: 'gemini-4-hydrogen-medium',
    recommendedEffort: 'medium',
    recommendedTier: 'balanced',
    rationale: 'balanced default',
    empirical: { tasks: 12, passRate: 88, avgCost: 0.14, bestModel: 'gemini-4-hydrogen-medium' },
    modelStats: {},
  };

  it('seed defaults from the recommendation and renders the badge', () => {
    const st = views.spawnState({ task: 'fix the readme typos', kind: 'docs', tasks: [], recommendation });
    assert.equal(st.tool, 'agy');
    assert.equal(st.model, 'gemini-4-hydrogen-medium');
    assert.equal(st.effort, 'medium');
    assert.equal(st.host, 'ovh');
    assert.equal(views.spawnBadge(st), 'agy / gemini-4-hydrogen-medium / medium [88% 1st-try pass, $0.14/pass]');
    const { lines } = views.spawnLines(st, 100);
    assert.ok(lines.some((l) => l.includes('Spawn Worker')));
    assert.ok(lines.some((l) => l.includes('88% 1st-try pass')));
  });

  it('cycles the fields and values, and maps keys to field moves and launch', () => {
    const st = views.spawnState({ task: 'x', kind: 'docs', tasks: [], recommendation });
    assert.equal(views.spawnFieldLabel(st), 'tool');
    views.spawnKey(st, '\t');
    assert.equal(views.spawnFieldLabel(st), 'model');
    views.spawnKey(st, '\t');
    assert.equal(views.spawnFieldLabel(st), 'effort');
    const before = st.effort;
    views.spawnKey(st, ' ');
    assert.notEqual(st.effort, before);
    views.spawnKey(st, '\t');
    assert.equal(views.spawnFieldLabel(st), 'host');
    views.spawnKey(st, ' ');
    assert.equal(st.host, 'mac');
    assert.ok(st.macReason, 'a mac host gets a default reason in the TUI');
    assert.deepEqual(views.spawnKey(st, '\x1b'), { cancel: true });
  });

  it('launches through runner.spawnHeadless and records the result', async () => {
    const st = views.spawnState({ task: 'x', kind: 'docs', tasks: [], recommendation });
    let seen = null;
    const r = await views.spawnLaunch(st, {
      spawnHeadless: async (opts) => { seen = opts; return { id: 'w_tui', pid: 99, command: 'agy x', logFile: '/tmp/w_tui.log', state: 'working' }; },
    });
    assert.equal(r.ok, true);
    assert.equal(seen.kind, 'agy');
    assert.equal(seen.placement, 'ovh');
    assert.equal(st.launched.id, 'w_tui');
  });

  it('sources pending tasks from a tasks.json file with their recommendation', () => {
    const dir = tmpDir('roostr-tasks-');
    const file = path.join(dir, 'tasks.json');
    fs.writeFileSync(file, JSON.stringify({
      version: 1,
      plan: 'plan.md',
      tasks: [
        { id: 'a-one', title: 'Do the first thing', kind: 'tooling', brief: 'b.md', report: 'r.md', status: 'pending' },
        { id: 'b-two', title: 'Already done', kind: 'docs', brief: 'b.md', report: 'r.md', status: 'done' },
      ],
    }));
    const pending = views.loadPendingSpawnTasks(file);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].id, 'a-one');
    assert.ok(pending[0].recommendation, 'enriched with an advisor recommendation');
    const st = views.spawnState({ tasks: pending, config: { defaultTool: 'claude', models: {}, taskKinds: {}, roles: {}, disabledModels: [] } });
    assert.equal(st.task, 'Do the first thing');
    assert.equal(st.kind, 'tooling');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

// -------------------------------------------------------- HTTP wiring

function makeMockReq({ method = 'GET', url = '/agents/', headers = {}, body = '', remoteAddress = '127.0.0.1' }) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = {};
  for (const [k, v] of Object.entries(headers)) req.headers[k.toLowerCase()] = v;
  req.socket = { remoteAddress };
  req.destroy = () => {};
  process.nextTick(() => {
    if (body !== undefined && body !== null && body !== '') {
      req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
    }
    req.emit('end');
  });
  return req;
}

function invokeHandler(handler, reqOpts) {
  return new Promise((resolve, reject) => {
    const req = makeMockReq(reqOpts);
    const headers = {};
    const chunks = [];
    const res = new EventEmitter();
    res.statusCode = 200;
    res.headersSent = false;
    res.setHeader = (name, value) => { headers[name.toLowerCase()] = value; };
    res.getHeader = (name) => headers[name.toLowerCase()];
    res.write = (chunk) => { res.headersSent = true; chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))); return true; };
    res.end = (chunk) => {
      if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      res.headersSent = true;
      res.emit('finish');
      resolve({ status: res.statusCode, headers, body: Buffer.concat(chunks).toString('utf8') });
    };
    res.destroy = () => resolve({ status: res.statusCode, headers, body: Buffer.concat(chunks).toString('utf8') });
    try {
      handler(req, res);
    } catch (err) {
      reject(err);
    }
  });
}

function httpHarness() {
  const { loadConfig } = require('../dashboard/src/config');
  const { createSecretStore } = require('../dashboard/src/secrets');
  const { createAuthService } = require('../dashboard/src/auth');
  const { createRateLimiter } = require('../dashboard/src/ratelimit');
  const { createAuditLogger } = require('../dashboard/src/audit');
  const { createApp } = require('../dashboard/src/app');

  const base = tmpDir('roostr-dash-spawn-');
  const configDir = path.join(base, 'config');
  const staticDir = path.join(base, 'static');
  const roostrStateDir = path.join(base, 'state');
  for (const d of [configDir, staticDir, roostrStateDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(staticDir, 'index.html'), '<h1>x</h1>');

  const config = loadConfig({
    PORT: '8971',
    RP_ID: 'example.ts.net',
    ORIGIN: 'https://example.ts.net',
    STATIC_DIR: staticDir,
    ROOSTR_STATE_DIR: roostrStateDir,
    ROOSTR_REPO_DIR: base,
    AGENT_STATUS_PATH: path.join(base, 'status.json'),
    ROOSTR_DASHBOARD_CONFIG_DIR: configDir,
  });
  const store = createSecretStore(config.configDir);
  const auth = createAuthService({ config, store, webauthn: {} });
  const herdr = { snapshotRaw: async () => '{}' };
  const rateLimiter = createRateLimiter({ maxRequests: 100, windowMs: 10000 });
  const audit = createAuditLogger(store.auditPath);

  const spawnCalls = [];
  const registryDeps = {
    governor: { canSpawn: () => ({ allowed: true }) },
    spawnHeadless: async (opts) => {
      spawnCalls.push(opts);
      return { id: 'w_http', pid: 7, command: 'agy go', logFile: path.join(roostrStateDir, 'logs', 'w_http.log'), state: 'working' };
    },
    ledger: { spawn: () => {} },
  };

  const handler = createApp({ config, store, auth, herdr, rateLimiter, audit, registryDeps });
  const token = 'orchestrator-token';
  fs.writeFileSync(path.join(roostrStateDir, 'tokens.json'), JSON.stringify({ tokens: [crypto.createHash('sha256').update(token).digest('hex')] }));

  return {
    handler,
    token,
    spawnCalls,
    roostrStateDir,
    cleanup: () => fs.rmSync(base, { recursive: true, force: true }),
  };
}

describe('spawn HTTP API', () => {
  it('POST /agents/api/spawn accepts an orchestrator token and returns the row', async () => {
    const h = httpHarness();
    try {
      const res = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/spawn',
        headers: { 'x-roostr-token': h.token },
        body: { task: 'ship it', tool: 'agy', effort: 'medium', host: 'ovh' },
      });
      assert.equal(res.status, 200, res.body);
      const parsed = JSON.parse(res.body);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.worker.id, 'w_http');
      assert.equal(h.spawnCalls.length, 1);
    } finally {
      h.cleanup();
    }
  });

  it('POST /agents/api/spawn rejects an unauthenticated caller', async () => {
    const h = httpHarness();
    try {
      const res = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/spawn',
        body: { task: 'ship it', tool: 'agy' },
      });
      assert.equal(res.status, 401);
    } finally {
      h.cleanup();
    }
  });

  it('POST /agents/api/spawn validates the pick', async () => {
    const h = httpHarness();
    try {
      const res = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/spawn',
        headers: { 'x-roostr-token': h.token },
        body: { task: 'ship it', tool: 'not-a-tool' },
      });
      assert.equal(res.status, 400);
      assert.match(JSON.parse(res.body).error, /disallowed tool/);
    } finally {
      h.cleanup();
    }
  });
});

describe('worker record merge', () => {
  it('a heartbeat keeps daemon-owned fields instead of wiping them', () => {
    const existing = {
      id: 'w', state: 'waiting-approval', hibernated: true,
      pendingApprovalId: 'apr_1', threadLink: 'https://x', archived: true,
      archivedAt: '2026-01-01T00:00:00.000Z', reapedAt: null, exitCode: null,
      usage: { totalTokens: 3 }, costUsd: 0.5,
    };
    const built = bridge.buildWorkerRecord({ id: 'w' }, existing, '2026-02-01T00:00:00.000Z');
    assert.equal(built.ok, true, built.error);
    assert.equal(built.value.hibernated, true);
    assert.equal(built.value.pendingApprovalId, 'apr_1');
    assert.equal(built.value.threadLink, 'https://x');
    assert.equal(built.value.archived, true);
    assert.deepEqual(built.value.usage, { totalTokens: 3 });
    assert.equal(built.value.costUsd, 0.5);
  });
});

'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const active = require('../src/active-sessions');
const { createActiveSessionsBridge } = require('../dashboard/src/active-sessions-bridge');
const { createApp } = require('../dashboard/src/app');
const { signSession } = require('../dashboard/src/session');

const NOW = Date.parse('2026-11-25T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;

let dir;

function iso(offsetMs) {
  return new Date(NOW + offsetMs).toISOString();
}

function worker(overrides = {}) {
  return {
    id: 'worker-1',
    owner: 'nora',
    host: 'ovh',
    task: 'ship the failsafe view',
    kind: 'opencode',
    state: 'working',
    session: 'ses_abc123',
    logFile: null,
    updatedAt: iso(-HOUR),
    ...overrides,
  };
}

function writeRegistry(records) {
  fs.writeFileSync(path.join(dir, 'registry.json'), JSON.stringify(records, null, 2) + '\n');
}

function list(options = {}) {
  return active.listActiveSessions({ dir, now: NOW, ...options });
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-active-sessions-'));
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('resume commands', () => {
  it('builds the exact command each tool accepts', () => {
    assert.equal(active.resumeCommand('opencode', 'ses_abc123'), 'opencode --session ses_abc123');
    assert.equal(active.resumeCommand('claude', '3f4b7f38-1111-2222-3333-444455556666'), 'claude --resume 3f4b7f38-1111-2222-3333-444455556666');
    assert.equal(active.resumeCommand('agy', '3f4b7f38-1111-2222-3333-444455556666'), 'agy --conversation 3f4b7f38-1111-2222-3333-444455556666');
    assert.equal(active.resumeCommand('antigravity', '3f4b7f38-1111-2222-3333-444455556666'), 'agy --conversation 3f4b7f38-1111-2222-3333-444455556666');
    assert.equal(active.resumeCommand('kilo', 'kilo-session-1'), 'kilo --session kilo-session-1');
    assert.equal(active.resumeCommand('t3', 'thread-1'), 't3 thread send thread-1');
    assert.equal(active.resumeCommand('dsh', 'sess-abc'), 'dsh --profile headless --session-id sess-abc');
  });

  it('has no command without a session', () => {
    assert.equal(active.resumeCommand('opencode', null), null);
    assert.equal(active.resumeCommand('t3', ''), null);
  });
});

describe('rows', () => {
  it('turns a missing session into an explicit fresh row', () => {
    const row = active.buildRow(worker({ session: null }), { dir });
    assert.equal(row.session, 'fresh');
    assert.equal(row.resumable, false);
    assert.equal(row.resumeCommand, null);
    assert.equal(row.threadLink, null);
  });

  it('keeps the t3 thread link and command', () => {
    const row = active.buildRow(worker({
      kind: 't3',
      session: 'thread-9',
      threadLink: 'https://t3.example/t/thread-9',
    }), { dir });
    assert.equal(row.resumable, true);
    assert.equal(row.resumeCommand, 't3 thread send thread-9');
    assert.equal(row.threadLink, 'https://t3.example/t/thread-9');
  });

  it('always carries a log path', () => {
    const row = active.buildRow(worker({ logFile: null }), { dir });
    assert.equal(row.logPath, path.join(dir, 'logs', 'worker-1.log'));
    const explicit = active.buildRow(worker({ logFile: '/tmp/custom.log' }), { dir });
    assert.equal(explicit.logPath, '/tmp/custom.log');
  });

  it('rejects a session id the tool would refuse', () => {
    const row = active.buildRow(worker({ kind: 'opencode', session: 'a-uuid-not-an-opencode-id' }), { dir });
    assert.equal(row.session, 'fresh');
    assert.equal(row.resumable, false);
  });
});

describe('list filtering and order', () => {
  it('includes failed rows inside 24h and excludes older ones', () => {
    writeRegistry([
      worker({ id: 'fresh-fail', state: 'failed', updatedAt: iso(-HOUR) }),
      worker({ id: 'old-fail', state: 'failed', updatedAt: iso(-25 * HOUR) }),
      worker({ id: 'done', state: 'done', updatedAt: iso(-HOUR) }),
    ]);
    const out = list();
    assert.deepEqual(out.sessions.map((r) => r.id), ['fresh-fail']);
  });

  it('keeps working, waiting-approval and idle rows', () => {
    writeRegistry([
      worker({ id: 'working', state: 'working' }),
      worker({ id: 'waiting', state: 'waiting-approval' }),
      worker({ id: 'idle', state: 'idle' }),
    ]);
    assert.deepEqual(list().sessions.map((r) => r.id).sort(), ['idle', 'waiting', 'working']);
  });

  it('sorts resumable first, then newest', () => {
    writeRegistry([
      worker({ id: 'fresh-newest', state: 'idle', session: null, updatedAt: iso(-1 * 60 * 1000) }),
      worker({ id: 'resumable-old', session: 'ses_old', updatedAt: iso(-10 * HOUR) }),
      worker({ id: 'resumable-new', session: 'ses_new', updatedAt: iso(-2 * HOUR) }),
    ]);
    assert.deepEqual(list().sessions.map((r) => r.id), ['resumable-new', 'resumable-old', 'fresh-newest']);
  });

  it('clamps the limit', () => {
    assert.equal(active.clampLimit(null), 100);
    assert.equal(active.clampLimit(''), 100);
    assert.equal(active.clampLimit('nope'), 100);
    assert.equal(active.clampLimit(0), 1);
    assert.equal(active.clampLimit(9999), 500);
    assert.equal(active.clampLimit('42'), 42);

    writeRegistry([
      worker({ id: 'a' }),
      worker({ id: 'b' }),
      worker({ id: 'c' }),
    ]);
    const out = list({ limit: 2 });
    assert.equal(out.sessions.length, 2);
    assert.equal(out.total, 3);
    assert.equal(out.limit, 2);
  });
});

describe('TUI detail', () => {
  it('shows the resume line and a copy-command button without executing', () => {
    const views = require('../src/board/views');
    const ui = require('../src/ui');
    ui.setColor(false);
    const row = {
      paneId: 'w1:p1', name: 'nora', isNamed: true, kind: 'opencode',
      model: { v: null }, effort: null, task: 'ship it', status: 'working', statusFor: 0,
      role: null, about: null, advisory: null, modelStats: null, budget: null,
      ctx: { v: null }, tokens: { v: null }, cost: { v: null, src: null }, ram: { v: null },
      price: null, cwd: null, session: 'ses_abc123', badges: [],
    };
    const box = views.detailBox(row, 120);
    assert.match(box.lines.join('\n'), /^  resume +opencode --session ses_abc123$/m);
    assert.ok(box.hits.some((h) => h.action === 'copy-command'));
    assert.ok(!box.hits.some((h) => h.action === 'resume'));
  });

  it('says fresh when the row has no session', () => {
    const views = require('../src/board/views');
    const ui = require('../src/ui');
    ui.setColor(false);
    const row = {
      paneId: 'w1:p1', name: 'nora', isNamed: true, kind: 'opencode',
      model: { v: null }, effort: null, task: 'ship it', status: 'idle', statusFor: 0,
      role: null, about: null, advisory: null, modelStats: null, budget: null,
      ctx: { v: null }, tokens: { v: null }, cost: { v: null, src: null }, ram: { v: null },
      price: null, cwd: null, session: null, badges: [],
    };
    const box = views.detailBox(row, 120);
    assert.match(box.lines.join('\n'), /^  resume +fresh$/m);
    assert.ok(!box.hits.some((h) => h.action === 'copy-command'));
  });
});

describe('bridge', () => {
  it('scopes the list to the injected state dir', () => {
    writeRegistry([worker()]);
    const bridge = createActiveSessionsBridge({ roostrStateDir: dir, now: NOW });
    assert.equal(bridge.list().sessions.length, 1);
  });
});

function makeReq({ url, headers = {} }) {
  const req = new EventEmitter();
  req.method = 'GET';
  req.url = url;
  req.headers = {};
  for (const [k, v] of Object.entries(headers)) req.headers[k.toLowerCase()] = v;
  req.socket = { remoteAddress: '127.0.0.1' };
  req.destroy = () => {};
  process.nextTick(() => req.emit('end'));
  return req;
}

function invoke(handler, opts) {
  return new Promise((resolve, reject) => {
    const req = makeReq(opts);
    const headers = {};
    const chunks = [];
    const res = new EventEmitter();
    res.statusCode = 200;
    res.headersSent = false;
    res.setHeader = (name, value) => { headers[name.toLowerCase()] = value; };
    res.write = (chunk) => { chunks.push(Buffer.from(String(chunk))); return true; };
    res.end = (chunk) => {
      if (chunk !== undefined) chunks.push(Buffer.from(String(chunk)));
      res.headersSent = true;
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

describe('GET /agents/api/active-sessions', () => {
  const secret = 'test-session-secret-test-session-secret';

  function harness() {
    return createApp({
      config: {
        publicDir: path.join(__dirname, '..', 'dashboard', 'public'),
        staticDir: dir,
        roostrStateDir: dir,
        now: NOW,
        roostrRepoDir: dir,
        namesPath: path.join(dir, 'names.json'),
        statusPath: path.join(dir, 'status.json'),
        origin: 'https://example.test',
        cookieName: 'roostr_session',
        sessionTtlMs: 12 * 60 * 60 * 1000,
      },
      store: { getSessionSecret: () => secret },
      auth: { hasCredentials: () => true },
      herdr: {},
      rateLimiter: { check: () => ({ allowed: true }) },
      audit: { log() {}, readRecent: () => [] },
      names: { snapshot() { return { agents: [] }; } },
    });
  }

  function cookie() {
    const token = signSession({ sub: 'pio', credId: 'cred', label: 'TestPhone' }, secret);
    return `roostr_session=${token}`;
  }

  it('returns 401 without a passkey session', async () => {
    const handler = harness();
    const res = await invoke(handler, { url: '/agents/api/active-sessions' });
    assert.equal(res.status, 401);
  });

  it('returns rows, clamps the limit and keeps the log path', async () => {
    writeRegistry([
      worker({ id: 'resumable', session: 'ses_abc123' }),
      worker({ id: 'fresh', session: null }),
    ]);
    const handler = harness();
    const res = await invoke(handler, {
      url: '/agents/api/active-sessions?limit=1',
      headers: { cookie: cookie() },
    });
    assert.equal(res.status, 200);
    const body = JSON.parse(res.body);
    assert.equal(body.sessions.length, 1);
    assert.equal(body.sessions[0].id, 'resumable');
    assert.equal(body.sessions[0].resumeCommand, 'opencode --session ses_abc123');
    assert.equal(body.sessions[0].logPath, path.join(dir, 'logs', 'resumable.log'));
    assert.equal(body.limit, 1);
  });
});

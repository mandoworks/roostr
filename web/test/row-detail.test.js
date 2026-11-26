'use strict';

// Row detail package: the optional task label from envelope to board, plus the
// full row fields that make a contributed run legible without a prompt.

const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const share = require('../../src/share');
const config = require('../../src/config');
const { LIMITS, sign, validateEnvelope, ingest } = require('../lib/ingest');
const { escapeHtml } = require('../lib/render');
const { recentFrom, labelFrom, tokensFrom, tokenProvenanceFrom, costSourceFrom, totalsFrom } = require('../lib/user-board');
const { renderSignedIn, renderRunDetail } = require('../lib/render-user');
const session = require('../lib/session');
const { createServer } = require('../server');

const NOW = Date.parse('2026-11-25T12:00:00.000Z');
const ROW_ID = '11111111-1111-4111-8111-111111111111';
const KEY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SECRET = Buffer.from('row-detail-secret', 'utf8');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-row-detail-'));
const saved = {
  stateDir: process.env.ROOSTR_STATE_DIR,
  config: process.env.ROOSTR_CONFIG,
  ledger: process.env.ROOSTR_LEDGER,
  share: process.env.ROOSTR_SHARE,
  labels: process.env.ROOSTR_SHARE_LABELS,
};

process.env.ROOSTR_STATE_DIR = tmpRoot;
process.env.ROOSTR_CONFIG = path.join(tmpRoot, 'config.json');
process.env.ROOSTR_LEDGER = path.join(tmpRoot, 'ledger.jsonl');
delete process.env.ROOSTR_SHARE;
delete process.env.ROOSTR_SHARE_LABELS;

after(() => {
  for (const [name, value] of [
    ['ROOSTR_STATE_DIR', saved.stateDir],
    ['ROOSTR_CONFIG', saved.config],
    ['ROOSTR_LEDGER', saved.ledger],
    ['ROOSTR_SHARE', saved.share],
    ['ROOSTR_SHARE_LABELS', saved.labels],
  ]) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

let seq = 0;
function stateFile() {
  return path.join(tmpRoot, `state-${++seq}.json`);
}

function ledgerFile() {
  return path.join(tmpRoot, `ledger-${++seq}.jsonl`);
}

function envelope(overrides = {}) {
  return {
    schema: 1,
    id: '11111111-2222-4333-8444-555555555555',
    at: '2026-11-25T11:30:00.000Z',
    host: 'ovh',
    tool: 'opencode',
    model: 'explabs/deepseek-v4.1-flash',
    effort: 'low',
    kind: 'feature',
    outcome: 'pass',
    rework: 0,
    durationMs: 120000,
    costUsd: 0.04,
    taskHash: 'a'.repeat(64),
    tokens: { v: 1234, provenance: 'reported' },
    source: 'roostr/0.0.0',
    ...overrides,
  };
}

function spawn(task, overrides = {}) {
  return {
    at: new Date(NOW - 60000).toISOString(),
    event: 'spawn',
    runId: `run-${++seq}`,
    kind: 'feature',
    task,
    effort: 'low',
    model: 'model-one',
    tool: 'opencode',
    ...overrides,
  };
}

function end(forRun) {
  return {
    at: new Date(NOW - 30000).toISOString(),
    event: 'outcome',
    runId: forRun.runId,
    outcome: 'pass',
    rework: 0,
    cost: 0.04,
    durationMs: 60000,
  };
}

function loadedWith(taskLabels) {
  return {
    config: { ...config.defaultConfig(), share: { mode: 'on', url: 'https://roostr.test', taskLabels } },
    warnings: [],
  };
}

// ---- envelope --------------------------------------------------------------

test('share: the label is the title prefix, not the task body', () => {
  const run = spawn('Fix the login timeout');
  const envl = share.envelopeFor(run, end(run), { host: 'test-host', labels: true });
  assert.equal(envl.taskLabel, 'Fix the login timeout');
  assert.equal(Object.hasOwn(envl, 'task'), false);
});

test('share: the label is cut at 80 characters and the tail never travels', () => {
  const task = `${'a'.repeat(70)}SECRET-TAIL`;
  const run = spawn(task);
  const envl = share.envelopeFor(run, end(run), { host: 'test-host', labels: true });
  assert.equal(envl.taskLabel.length, 80);
  assert.equal(envl.taskLabel, `${'a'.repeat(70)}SECRET-TAI`);
  assert.equal(JSON.stringify(envl).includes('L'), true);
  assert.equal(JSON.stringify(envl).includes('SECRET-TAIL'), false);
});

test('share: newlines, tabs and control characters fold to one line', () => {
  assert.equal(labelFrom('fix\n\tthe  \u0007login\u0000 timeout'), 'fix the login timeout');
  assert.equal(labelFrom('   '), null);
  assert.equal(labelFrom(null), null);
  const run = spawn('fix\r\nthe login');
  const envl = share.envelopeFor(run, end(run), { host: 'test-host', labels: true });
  assert.equal(envl.taskLabel, 'fix the login');
});

test('share: an empty or missing task leaves taskLabel out entirely', () => {
  for (const task of [undefined, null, '   ']) {
    const run = spawn(task);
    const envl = share.envelopeFor(run, end(run), { host: 'test-host' });
    assert.equal(Object.hasOwn(envl, 'taskLabel'), false);
  }
});

test('share: labels are off by default and the switches win', () => {
  assert.equal(config.defaultConfig().share.taskLabels, false);
  assert.equal(config.normalize({ share: { taskLabels: true } }).config.share.taskLabels, true);
  const typo = config.normalize({ share: { taskLabels: 'off' } });
  assert.equal(typo.config.share.taskLabels, false);
  assert.ok(typo.warnings.some((w) => w.includes('share.taskLabels')));

  config.saveConfig({ ...config.defaultConfig(), share: { mode: 'on', url: 'https://roostr.test', taskLabels: false } });
  process.env.ROOSTR_SHARE_LABELS = 'on';
  assert.equal(config.loadConfig().config.share.taskLabels, true);
  assert.equal(share.effectiveLabelsFor({ ROOSTR_SHARE_LABELS: 'off' }, loadedWith(true)), false);
  assert.equal(share.effectiveLabelsFor({ ROOSTR_SHARE_LABELS: 'on' }, loadedWith(false)), true);
  delete process.env.ROOSTR_SHARE_LABELS;
  assert.equal(config.loadConfig().config.share.taskLabels, false);
});

test('share: enable-labels and disable-labels flip the stored preference', async () => {
  const out = { write: () => {} };
  assert.equal(await share.main(['disable-labels'], { stdout: out, stderr: out }), 0);
  assert.equal(config.loadRaw(config.configPath()).config.share.taskLabels, false);
  assert.equal(await share.main(['enable-labels'], { stdout: out, stderr: out }), 0);
  assert.equal(config.loadRaw(config.configPath()).config.share.taskLabels, true);
});

test('share: labels off omits taskLabel from a dry run, nothing else changes', async () => {
  const run = spawn('Fix the login timeout');
  const file = ledgerFile();
  fs.writeFileSync(file, `${JSON.stringify(run)}\n${JSON.stringify(end(run))}\n`);
  const deps = {
    env: {},
    ledgerFile: file,
    stateFile: stateFile(),
    now: NOW,
    host: 'test-host',
    dryRun: true,
    sleep: async () => {},
  };

  const on = await share.sync({ ...deps, config: loadedWith(true) });
  assert.equal(on.envelopes[0].taskLabel, 'Fix the login timeout');
  assert.equal(on.envelopes[0].tool, 'opencode');
  assert.equal(on.envelopes[0].host, 'test-host');

  const off = await share.sync({ ...deps, stateFile: stateFile(), config: loadedWith(false) });
  assert.equal(Object.hasOwn(off.envelopes[0], 'taskLabel'), false);
  assert.equal(off.envelopes[0].tool, 'opencode');
  assert.equal(off.envelopes[0].host, 'test-host');

  const envOff = await share.sync({
    ...deps,
    stateFile: stateFile(),
    config: loadedWith(true),
    env: { ROOSTR_SHARE_LABELS: 'off' },
  });
  assert.equal(Object.hasOwn(envOff.envelopes[0], 'taskLabel'), false);
});

test('share: export follows the same label switch as sync', async () => {
  const run = spawn('Fix the login timeout');
  const file = ledgerFile();
  fs.writeFileSync(file, `${JSON.stringify(run)}\n${JSON.stringify(end(run))}\n`);
  const deps = { env: {}, ledgerFile: file, now: NOW, host: 'test-host', stateFile: stateFile() };
  let out = '';
  const stdout = { write: (chunk) => { out += chunk; } };
  assert.equal(await share.main(['export'], { ...deps, config: loadedWith(false), stdout, stderr: stdout }), 0);
  assert.equal(Object.hasOwn(JSON.parse(out)[0], 'taskLabel'), false);
});

// ---- ingest ----------------------------------------------------------------

function createStore() {
  const keys = new Map();
  const rows = [];
  return {
    rows,
    async getKey(id) {
      return keys.get(id) || null;
    },
    async registerKey({ id, secretHash }) {
      const key = { id, secret_hash: secretHash, verified: false };
      keys.set(id, key);
      return key;
    },
    async isDuplicate(keyId, id) {
      return rows.some((row) => row.key_id === keyId && row.id === id);
    },
    async countSince() {
      return rows.length;
    },
    async insertContribution(row) {
      rows.push(row);
    },
    async touchKey() {},
  };
}

async function send(store, body) {
  const text = JSON.stringify(body);
  return ingest({
    headers: {
      'x-roostr-key': KEY_ID,
      'x-roostr-timestamp': String(Math.floor(NOW / 1000)),
      'x-roostr-signature': sign(KEY_ID, KEY_ID, Math.floor(NOW / 1000), text),
    },
    body: Buffer.from(text, 'utf8'),
    store,
    nowMs: NOW,
  });
}

test('ingest: accepts and stores a task label, sanitized to one line', async () => {
  const store = createStore();
  const result = await send(store, envelope({ taskLabel: 'Fix\n\tthe login' }));
  assert.equal(result.status, 201);
  assert.equal(store.rows[0].task_label, 'Fix the login');
  assert.equal(LIMITS.taskLabel, 80);
});

test('ingest: an oversized label is rejected and the row is not stored', async () => {
  const store = createStore();
  const result = await send(store, envelope({ taskLabel: 'm'.repeat(81) }));
  assert.equal(result.status, 400);
  assert.equal(result.body.errors[0].field, 'taskLabel');
  assert.match(result.body.errors[0].message, /longer than 80/);
  assert.equal(store.rows.length, 0);
});

test('ingest: 80 characters pass and a non-string label fails', () => {
  const ok = validateEnvelope(envelope({ taskLabel: 'm'.repeat(80) }), NOW);
  assert.equal(ok.ok, true);
  assert.equal(ok.row.taskLabel.length, 80);

  const bad = validateEnvelope(envelope({ taskLabel: 42 }), NOW);
  assert.equal(bad.ok, false);
  assert.equal(bad.errors[0].field, 'taskLabel');

  const none = validateEnvelope(envelope({ taskLabel: null }), NOW);
  assert.equal(none.ok, true);
  assert.equal(none.row.taskLabel, null);
});

test('ingest: an unknown prompt field stays out while the label is kept', () => {
  const result = validateEnvelope(envelope({ taskLabel: 'a title', prompt: 'the whole body' }), NOW);
  assert.equal(result.ok, true);
  assert.equal(result.row.taskLabel, 'a title');
  assert.equal(Object.hasOwn(result.row, 'prompt'), false);
});

// ---- board data ------------------------------------------------------------

test('board: a row maps every field and the label is sanitized and cut', () => {
  const row = recentFrom({
    id: ROW_ID,
    at: '2026-11-20T10:00:00.000Z',
    host: 'ovh',
    tool: 'opencode',
    model: 'model-one',
    effort: 'low',
    kind: 'feature',
    task_label: ` ${'x'.repeat(90)}\n`,
    outcome: 'fail',
    duration_ms: 90000,
    rework: 3,
    tokens: { v: 1234 },
    cost_usd: '0.100000',
    anomaly: true,
    verified: true,
    private: false,
  });
  assert.equal(row.taskLabel.length, 80);
  assert.equal(row.tokens, 1234);
  assert.equal(row.anomaly, true);
  assert.equal(row.signed, true);
  assert.equal(row.private, false);
});

test('board: token shapes are safe and never throw', () => {
  assert.equal(tokensFrom({ v: 12 }), 12);
  assert.equal(tokensFrom('{"v":7}'), 7);
  assert.equal(tokensFrom('not json'), null);
  assert.equal(tokensFrom(null), null);
});

test('board: provenance is read from the row and a value outside the set drops', () => {
  assert.equal(costSourceFrom('measured'), 'measured');
  assert.equal(costSourceFrom(' estimated '), 'estimated');
  assert.equal(costSourceFrom('n/a'), 'n/a');
  assert.equal(costSourceFrom('vibes'), null);
  assert.equal(costSourceFrom(null), null);
  assert.equal(tokenProvenanceFrom({ v: 1, provenance: 'reported' }), 'reported');
  assert.equal(tokenProvenanceFrom('{"v":1,"provenance":"estimated"}'), 'estimated');
  assert.equal(tokenProvenanceFrom({ v: 1, provenance: 'vibes' }), null);
  assert.equal(tokenProvenanceFrom({ v: 1 }), null);

  const row = recentFrom({
    id: ROW_ID,
    at: '2026-11-20T10:00:00.000Z',
    outcome: 'pass',
    tokens: { v: 9, provenance: 'estimated' },
    cost_usd: '0.010000',
    cost_source: 'measured',
  });
  assert.equal(row.tokenProvenance, 'estimated');
  assert.equal(row.costSource, 'measured');

  const dropped = recentFrom({
    id: ROW_ID,
    at: '2026-11-20T10:00:00.000Z',
    outcome: 'pass',
    tokens: { v: 9, provenance: 'vibes' },
    cost_source: 'vibes',
  });
  assert.equal(dropped.tokenProvenance, null);
  assert.equal(dropped.costSource, null);
});

test('board: a measured cost and reported tokens carry their source tag', () => {
  const row = recentFrom({
    id: ROW_ID,
    at: '2026-11-20T10:00:00.000Z',
    tool: 'opencode',
    model: 'model-one',
    effort: 'low',
    outcome: 'pass',
    tokens: { v: 1234, provenance: 'reported' },
    cost_usd: '0.100000',
    cost_source: 'measured',
  });
  const html = renderSignedIn({ template: template(), userRow: { handle: 'h' }, data: dataWith([row]) });

  assert.ok(html.includes('1,234 <span class="tag provenance tokens" data-provenance="tokens">reported</span>'));
  assert.ok(html.includes('$0.1000 <span class="tag provenance cost" data-provenance="cost">measured</span>'));
});

test('board: an estimated figure says estimated, and a missing one says unknown', () => {
  const estimated = recentFrom({
    id: ROW_ID,
    at: '2026-11-20T10:00:00.000Z',
    tool: 'opencode',
    outcome: 'pass',
    tokens: { v: 5, provenance: 'estimated' },
    cost_usd: '0.002000',
    cost_source: 'estimated',
  });
  const known = renderSignedIn({ template: template(), userRow: { handle: 'h' }, data: dataWith([estimated]) });
  assert.ok(known.includes('data-provenance="tokens">estimated</span>'));
  assert.ok(known.includes('data-provenance="cost">estimated</span>'));

  const missing = recentFrom({ id: ROW_ID, at: '2026-11-20T10:00:00.000Z', outcome: 'pass', tokens: null, cost_usd: null });
  const html = renderSignedIn({ template: template(), userRow: { handle: 'h' }, data: dataWith([missing]) });
  const unknowns = html.match(/data-provenance="(?:cost|tokens)">unknown<\/span>/g) || [];
  assert.equal(unknowns.length, 2);
  assert.equal(html.includes('data-provenance="cost"></span>'), false);
});

test('detail: cost and token provenance render on the run detail', () => {
  const row = {
    id: ROW_ID,
    at: '2026-11-20T10:00:00.000Z',
    tool: 'opencode',
    model: 'model-one',
    effort: 'low',
    outcome: 'pass',
    tokens: { v: 1234, provenance: 'reported' },
    cost_usd: '0.020000',
    cost_source: 'estimated',
  };
  const html = renderRunDetail({ row });
  assert.ok(html.includes('1,234 <span class="tag provenance tokens" data-provenance="tokens">reported</span>'));
  assert.ok(html.includes('$0.0200 <span class="tag provenance cost" data-provenance="cost">estimated</span>'));

  const bare = renderRunDetail({ row: { id: ROW_ID, outcome: 'pass' } });
  const unknowns = bare.match(/data-provenance="(?:cost|tokens)">unknown<\/span>/g) || [];
  assert.equal(unknowns.length, 2);
});

function template() {
  return '<!doctype html><body data-state="{{state}}"><main>{{main}}</main></body>';
}

function dataWith(rows) {
  return { totals: totalsFrom({ runs: rows.length }), breakdown: [], recent: rows, keys: [] };
}

test('board: every field and both badges render, with the private toggle', () => {
  const row = recentFrom({
    id: ROW_ID,
    at: '2026-11-20T10:00:00.000Z',
    host: 'ovh',
    tool: 'opencode',
    model: 'model-one',
    effort: 'low',
    kind: 'feature',
    task_label: 'Fix the login timeout',
    outcome: 'fail',
    duration_ms: 90000,
    rework: 3,
    tokens: { v: 1234 },
    cost_usd: '0.100000',
    anomaly: true,
    verified: true,
    private: false,
  });
  const html = renderSignedIn({ template: template(), userRow: { handle: 'h' }, data: dataWith([row]) });

  for (const fragment of [
    'Task label',
    '>Date<',
    '>Tool<',
    '>Host<',
    '>Tokens<',
    '>Anomaly<',
    '>Signed<',
    '2026-11-20',
    'opencode',
    'ovh',
    'model-one',
    'feature',
    'Fix the login timeout',
    '>fail<',
    '1m 30s',
    '>3<',
    '1,234',
    '$0.1000',
    '>anomaly<',
    '>signed<',
    'Make private',
    'data-next="1"',
  ]) {
    assert.ok(html.includes(fragment), fragment);
  }
  assert.ok(html.includes('data-provenance="tokens"'));
  assert.ok(html.includes('data-provenance="cost"'));
  assert.ok(html.includes('>unknown</span>'));
});

test('board: missing label, host and tokens get a muted placeholder beside tool and host', () => {
  const row = recentFrom({
    id: ROW_ID,
    at: '2026-11-20T10:00:00.000Z',
    host: null,
    tool: 'opencode',
    model: 'model-one',
    effort: 'low',
    kind: null,
    task_label: null,
    outcome: 'pass',
    duration_ms: null,
    rework: 0,
    tokens: null,
    cost_usd: null,
    anomaly: false,
    verified: false,
    private: false,
  });
  const html = renderSignedIn({ template: template(), userRow: { handle: 'h' }, data: dataWith([row]) });

  assert.ok(html.includes('(no label)'));
  assert.ok(html.includes('>opencode<'));
  assert.ok(html.includes('>n/a<'));
  assert.ok(html.includes('>none<'));
  assert.ok(html.includes('>unsigned<'));
  assert.ok(html.includes('<td data-label="Tool">'));
  assert.ok(html.includes('<td data-label="Host">'));
});

test('board: a script in a label is escaped', () => {
  const row = recentFrom({
    id: ROW_ID,
    at: '2026-11-20T10:00:00.000Z',
    task_label: '<b>a&b</b>',
    outcome: 'pass',
  });
  const html = renderSignedIn({ template: template(), userRow: { handle: 'h' }, data: dataWith([row]) });
  assert.ok(html.includes('&lt;b&gt;a&amp;b&lt;/b&gt;'));
  assert.equal(html.includes('<b>a&b</b>'), false);
  assert.equal(escapeHtml('<b>'), '&lt;b&gt;');
});

// ---- private toggle through the server ------------------------------------

function boardStore() {
  const users = new Map();
  const keys = new Map();
  const userKeys = new Set();
  const contributions = new Map();
  const sessions = new Map();

  const user = { id: crypto.randomUUID(), email: 'owner@example.com', handle: 'user-handle', display_name: null };
  users.set(user.id, user);
  keys.set(KEY_ID, { id: KEY_ID, handle: 'key-aaaa', verified: true });
  userKeys.add(`${user.id}:${KEY_ID}`);
  contributions.set(`${KEY_ID}:${ROW_ID}`, {
    id: ROW_ID,
    key_id: KEY_ID,
    at: new Date('2026-11-20T10:00:00.000Z'),
    host: 'ovh',
    tool: 'opencode',
    model: 'model-one',
    effort: 'low',
    kind: 'feature',
    task_label: 'Fix the login timeout',
    outcome: 'pass',
    rework: 1,
    duration_ms: 65000,
    tokens: { v: 10 },
    cost_usd: '0.100000',
    private: false,
    anomaly: false,
    verified: true,
  });

  const own = () => [...contributions.values()].filter((r) => userKeys.has(`${user.id}:${r.key_id}`));

  return {
    user,
    contributions,
    async getUser(id) {
      return users.get(id) || null;
    },
    async createSession({ id, userId, expiresAt }) {
      sessions.set(id, { userId, expiresAt });
    },
    async getSessionUser(id, now) {
      const row = sessions.get(id);
      if (!row || row.expiresAt <= now) return null;
      return users.get(row.userId) || null;
    },
    async deleteSession(id) {
      sessions.delete(id);
    },
    async claimedKeys() {
      return [...keys.values()];
    },
    async userTotals() {
      const rows = own();
      return { runs: rows.length, first_try_pass: rows.length, rework: 1, spend_usd: 0.1, verified_runs: rows.length };
    },
    async userBreakdown() {
      return [{ tool: 'opencode', model: 'model-one', effort: 'low', runs: 1, first_try_pass: 1, spend_usd: 0.1, rework: 1 }];
    },
    async recentContributions() {
      return own();
    },
    async setContributionPrivate(userId, contributionId, isPrivate) {
      for (const row of contributions.values()) {
        if (row.id === contributionId && userKeys.has(`${userId}:${row.key_id}`)) {
          row.private = isPrivate;
          return true;
        }
      }
      return false;
    },
    async leaderboard() {
      return [];
    },
    async filterOptions() {
      return { efforts: [], tools: [] };
    },
    async health() {
      return true;
    },
  };
}

function once(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function req(port, pathname, { cookie = '', method = 'GET', body } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  if (method !== 'GET') {
    headers['x-roostr-csrf'] = '1';
    headers.origin = `http://127.0.0.1:${port}`;
    headers['content-type'] = 'application/json';
  }
  return fetch(`http://127.0.0.1:${port}${pathname}`, {
    method,
    headers,
    redirect: 'manual',
    body: method === 'GET' ? undefined : JSON.stringify(body === undefined ? {} : body),
  });
}

test('board: the private toggle still works through the existing route', async () => {
  const store = boardStore();
  const sessionId = crypto.randomUUID();
  await store.createSession({ id: sessionId, userId: store.user.id, expiresAt: new Date(Date.now() + 60000) });
  const cookie = `roostr_user=${session.signSessionId(SECRET, sessionId)}`;
  const server = createServer({ store, sessionSecret: SECRET });
  const port = await once(server);
  try {
    const before = await (await req(port, '/user/', { cookie })).text();
    assert.ok(before.includes('Fix the login timeout'));
    assert.ok(before.includes('>public<'));
    assert.ok(before.includes('Make private'));

    const res = await req(port, `/api/user/contribution/${ROW_ID}/private`, {
      cookie,
      method: 'POST',
      body: { private: true },
    });
    assert.equal(res.status, 200);
    assert.equal(store.contributions.get(`${KEY_ID}:${ROW_ID}`).private, true);

    const afterHtml = await (await req(port, '/user/', { cookie })).text();
    assert.ok(afterHtml.includes('is-private'));
    assert.ok(afterHtml.includes('>private<'));
    assert.ok(afterHtml.includes('Make public'));
    assert.ok(afterHtml.includes('data-next="0"'));
  } finally {
    server.close();
  }
});

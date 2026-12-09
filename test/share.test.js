'use strict';
const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const share = require('../src/share');
const config = require('../src/config');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-share-'));

const saved = {
  stateDir: process.env.ROOSTR_STATE_DIR,
  ledger: process.env.ROOSTR_LEDGER,
  config: process.env.ROOSTR_CONFIG,
  mode: process.env.ROOSTR_SHARE,
  host: process.env.ROOSTR_SHARE_HOST,
};

process.env.ROOSTR_STATE_DIR = tmpRoot;
process.env.ROOSTR_LEDGER = path.join(tmpRoot, 'orchestration.jsonl');
process.env.ROOSTR_CONFIG = path.join(tmpRoot, 'config.json');
delete process.env.ROOSTR_SHARE;
delete process.env.ROOSTR_SHARE_HOST;

const NOW = Date.parse('2026-11-25T12:00:00.000Z');
let seq = 0;
let runSeq = 0;

function ledgerFile() {
  return path.join(tmpRoot, `ledger-${++seq}.jsonl`);
}

function stateFile() {
  return path.join(tmpRoot, `state-${++seq}.json`);
}

function keyFile() {
  return path.join(tmpRoot, `key-${++seq}.json`);
}

function writeLedger(file, rows) {
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

function run(task = 'fix the login timeout', overrides = {}) {
  return {
    at: new Date(NOW - 60000).toISOString(),
    event: 'spawn',
    runId: `run-${++runSeq}`,
    paneId: 'w1:p1',
    role: 'worker',
    kind: 'feature',
    task,
    tier: 'balanced',
    effort: 'medium',
    model: 'explabs/deepseek-v4.1-flash',
    ...overrides,
  };
}

function end(spawn, overrides = {}) {
  return {
    at: new Date(NOW - 30000).toISOString(),
    event: 'outcome',
    runId: spawn.runId,
    outcome: 'pass',
    rework: 0,
    cost: 0.04,
    durationMs: 120000,
    ...overrides,
  };
}

function bundle(overrides = {}) {
  const spawn = run();
  const outcome = end(spawn);
  writeLedger(process.env.ROOSTR_LEDGER, [spawn, outcome]);
  return {
    ledgerFile: process.env.ROOSTR_LEDGER,
    stateFile: stateFile(),
    keyFile: keyFile(),
    config: { config: { ...config.defaultConfig(), share: { mode: 'on', url: 'https://roostr.test' } }, warnings: [] },
    env: {},
    host: 'test-host',
    now: NOW,
    sleep: async () => {},
    ...overrides,
  };
}

function calls(fetch) {
  const seen = [];
  return {
    seen,
    fetch: async (url, opts) => {
      seen.push({ url, opts });
      return fetch(url, opts, seen.length);
    },
  };
}

beforeEach(() => {
  delete process.env.ROOSTR_SHARE;
});

after(() => {
  for (const [name, value] of [
    ['ROOSTR_STATE_DIR', saved.stateDir],
    ['ROOSTR_LEDGER', saved.ledger],
    ['ROOSTR_CONFIG', saved.config],
    ['ROOSTR_SHARE', saved.mode],
    ['ROOSTR_SHARE_HOST', saved.host],
  ]) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('share: envelope joins spawn and outcome, hashes the task and omits taskLabel by default', () => {
  const spawn = run('fix the login timeout in secret-repo');
  const outcome = end(spawn, { rework: 2 });
  const envl = share.envelopeFor(spawn, outcome, { host: 'test-host' });

  assert.deepEqual(Object.keys(envl), [
    'schema', 'id', 'at', 'host', 'tool', 'model', 'effort', 'kind',
    'outcome', 'rework', 'durationMs', 'costUsd', 'costSource', 'taskHash', 'skills', 'source',
  ]);
  assert.equal(envl.schema, 1);
  assert.equal(envl.id, spawn.runId);
  assert.equal(envl.host, 'test-host');
  assert.equal(envl.model, 'explabs/deepseek-v4.1-flash');
  assert.equal(envl.effort, 'medium');
  assert.equal(envl.kind, 'feature');
  assert.equal(envl.outcome, 'pass');
  assert.equal(envl.rework, 2);
  assert.equal(envl.durationMs, 120000);
  assert.equal(envl.costUsd, 0.04);
  assert.equal(envl.costSource, 'measured');
  assert.equal(envl.taskHash, crypto.createHash('sha256').update('fix the login timeout in secret-repo').digest('hex'));
  assert.equal('tokens' in envl, false);
  assert.match(envl.source, /^roostr\//);
  assert.equal('taskLabel' in envl, false);
  assert.equal(Object.prototype.hasOwnProperty.call(envl, 'task'), false);
  const raw = JSON.stringify(envl);
  assert.equal(raw.includes('w1:p1'), false);
  assert.equal(raw.includes('"task"'), false);

  const optedIn = share.envelopeFor(spawn, outcome, { host: 'test-host', labels: true, secret: 'k-secret' });
  assert.equal(optedIn.taskLabel, 'fix the login timeout in secret-repo');
  assert.equal(optedIn.taskHash, crypto.createHmac('sha256', 'k-secret').update('fix the login timeout in secret-repo').digest('hex'));
});

test('share: envelope carries only skill name, hash and read, and drops malformed entries', () => {
  const spawn = run('with skills', {
    skills: [
      { name: 'human-please', hash: 'b'.repeat(64), read: true, bytes: 4000 },
      { name: 'no-hash', bytes: 2 },
      { name: 'code-review', hash: 'c'.repeat(64), read: false },
    ],
  });
  const envl = share.envelopeFor(spawn, end(spawn), { host: 'test-host' });
  assert.deepEqual(envl.skills, [
    { name: 'human-please', hash: 'b'.repeat(64), read: true },
    { name: 'code-review', hash: 'c'.repeat(64), read: false },
  ]);
  const raw = JSON.stringify(envl.skills);
  assert.equal(raw.includes('bytes'), false);
});

test('share: config defaults off and ROOSTR_SHARE=off wins over the stored mode', () => {
  assert.deepEqual(config.defaultConfig().share, { mode: 'off', url: 'https://roostr.mando.works', taskLabels: false });
  const parsed = config.normalize({ share: { mode: 'off', url: 'https://example.test/' } });
  assert.deepEqual(parsed.config.share, { mode: 'off', url: 'https://example.test', taskLabels: false });

  config.saveConfig({ ...config.defaultConfig(), share: { mode: 'on', url: 'https://roostr.mando.works' } });
  assert.equal(config.loadConfig().config.share.mode, 'on');
  process.env.ROOSTR_SHARE = 'off';
  assert.equal(config.loadConfig().config.share.mode, 'off');
  delete process.env.ROOSTR_SHARE;
  assert.equal(config.loadConfig().config.share.mode, 'on');
});

test('share: mode off sends nothing, a dry run sends nothing, export still lists rows', async () => {
  const deps = bundle();
  const off = bundle({
    config: { config: { ...config.defaultConfig(), share: { mode: 'off', url: 'https://roostr.test' } }, warnings: [] },
  });
  const counter = calls(async () => ({ ok: true, status: 200 }));
  const res = await share.sync({ ...off, fetch: counter.fetch });
  assert.equal(res.sent, 0);
  assert.equal(counter.seen.length, 0);

  const dry = await share.sync({ ...deps, dryRun: true, fetch: counter.fetch });
  assert.equal(dry.sent, 0);
  assert.equal(dry.envelopes.length, 1);
  assert.equal(counter.seen.length, 0);

  const exported = await share.pendingEnvelopes(deps);
  assert.deepEqual(exported, dry.envelopes);
});

test('share: private and already-uploaded runs are skipped', () => {
  const spawn = run('a');
  const second = run('b');
  const file = ledgerFile();
  const sf = stateFile();
  writeLedger(file, [spawn, end(spawn), second, end(second)]);
  share.writeState({ private: [spawn.runId], uploaded: [second.runId], queue: [] }, sf);
  const envl = share.pendingEnvelopes({ ledgerFile: file, stateFile: sf, now: NOW, host: 'test' });
  assert.equal(envl.length, 0);

  share.writeState({ private: [spawn.runId], uploaded: [], queue: [] }, sf);
  const onlySecond = share.pendingEnvelopes({ ledgerFile: file, stateFile: sf, now: NOW, host: 'test' });
  assert.deepEqual(onlySecond.map((e) => e.id), [second.runId]);
});

test('share: only terminal outcomes from the last 30 days are eligible', () => {
  const old = run('old', { at: new Date(NOW - 31 * 24 * 60 * 60 * 1000).toISOString() });
  const open = run('open');
  const file = ledgerFile();
  writeLedger(file, [old, end(old), open]);
  const envl = share.pendingEnvelopes({ ledgerFile: file, stateFile: stateFile(), now: NOW, host: 'test' });
  assert.equal(envl.length, 0);
});

test('share: 429 stops the run and keeps the rest queued', async () => {
  const a = run('a');
  const b = run('b');
  const file = ledgerFile();
  const sf = stateFile();
  writeLedger(file, [a, end(a), b, end(b)]);
  const counter = calls(async () => ({ ok: false, status: 429 }));
  const res = await share.sync({ ...bundle(), ledgerFile: file, stateFile: sf, fetch: counter.fetch, sleep: async () => {} });

  assert.equal(res.stopped, true);
  assert.equal(counter.seen.length, 1);
  assert.equal(res.failed, 1);
  const stored = share.readState(sf);
  assert.deepEqual(stored.uploaded, []);
  assert.deepEqual(stored.queue, [a.runId, b.runId]);
  assert.equal(stored.lastError.error, 'http 429');
});

test('share: 500 retries, then records the error and keeps it queued', async () => {
  const spawn = run();
  const file = ledgerFile();
  const sf = stateFile();
  writeLedger(file, [spawn, end(spawn)]);
  let n = 0;
  const counter = calls(async () => {
    n++;
    return n < 3 ? { ok: false, status: 500 } : { ok: true, status: 200 };
  });
  const res = await share.sync({ ...bundle(), ledgerFile: file, stateFile: sf, fetch: counter.fetch, sleep: async () => {} });
  assert.equal(counter.seen.length, 3);
  assert.equal(res.sent, 1);

  const failing = ledgerFile();
  const spawn2 = run('second');
  writeLedger(failing, [spawn2, end(spawn2)]);
  const always = calls(async () => ({ ok: false, status: 500 }));
  const res2 = await share.sync({ ...bundle(), ledgerFile: failing, stateFile: sf, fetch: always.fetch, sleep: async () => {} });
  assert.equal(always.seen.length, 3);
  assert.equal(res2.failed, 1);
  const stored = share.readState(sf);
  assert.deepEqual(stored.queue, [spawn2.runId]);
  assert.equal(stored.lastError.error, 'http 500');
});

test('share: a network error never throws out of sync', async () => {
  const spawn = run();
  const file = ledgerFile();
  const sf = stateFile();
  writeLedger(file, [spawn, end(spawn)]);
  const res = await share.sync({
    ...bundle(),
    ledgerFile: file,
    stateFile: sf,
    fetch: async () => { throw new Error('ECONNREFUSED'); },
    sleep: async () => {},
  });
  assert.equal(res.failed, 1);
  assert.equal(share.readState(sf).lastError.error, 'ECONNREFUSED');
});

test('share: key is created once, mode 0600, and reused; secret never printed', async () => {
  const first = bundle();
  await share.sync({ ...first, fetch: async () => ({ ok: true, status: 200 }) });
  const keyPath = first.keyFile;
  const key = JSON.parse(fs.readFileSync(keyPath, 'utf8'));
  assert.match(key.id, /^[0-9a-f-]{36}$/);
  assert.match(key.secret, /^[0-9a-f]{64}$/);
  assert.notEqual(key.secret, key.id);
  assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
  assert.equal(fs.statSync(first.stateFile).mode & 0o777, 0o600);

  const second = bundle({ keyFile: keyPath });
  await share.sync({ ...second, fetch: async () => ({ ok: true, status: 200 }) });
  assert.equal(JSON.parse(fs.readFileSync(keyPath, 'utf8')).id, key.id);

  let out = '';
  const code = await share.main(['status', '--json'], {
    ...second,
    config: first.config,
    stdout: { write: (chunk) => { out += chunk; } },
    stderr: { write: () => {} },
  });
  assert.equal(code, 0);
  assert.equal(JSON.parse(out).keyId, key.id);
  assert.equal(JSON.parse(out).keyId, key.id);
});

test('share: cost is computed from recorded usage and the pricing table', () => {
  const spawn = { runId: 'r', at: '2026-11-25T00:00:00.000Z', paneId: 'w', model: 'gemini-4-argon', task: 'x' };
  const outcome = { runId: 'r', outcome: 'pass', rework: 0 };
  const row = { id: 'w', usage: { input: 1000000, output: 1000000 } };
  const envl = share.envelopeFor(spawn, outcome, { row, labels: false });
  assert.equal(envl.tokens.v, 2000000);
  assert.ok(envl.costUsd > 0);
  assert.equal(envl.costSource, 'estimated');
  assert.equal(envl.tokens.provenance, 'reported');
  const none = share.envelopeFor(spawn, outcome, { labels: false });
  assert.equal('costUsd' in none, false);
  assert.equal('costSource' in none, false);
  assert.equal('tokens' in none, false);
});

test('share: a reported cost is measured, a priced one is estimated', () => {
  const spawn = { runId: 'r', at: '2026-11-25T00:00:00.000Z', paneId: 'w', model: 'gemini-4-argon', task: 'x' };

  const measured = share.envelopeFor(spawn, { runId: 'r', outcome: 'pass', cost: 0.04 }, { labels: false });
  assert.equal(measured.costUsd, 0.04);
  assert.equal(measured.costSource, 'measured');

  const zero = share.envelopeFor(spawn, { runId: 'r', outcome: 'pass', cost: 0 }, { labels: false });
  assert.equal(zero.costUsd, 0);
  assert.equal(zero.costSource, 'measured');

  const estimated = share.envelopeFor(
    spawn,
    { runId: 'r', outcome: 'pass' },
    { labels: false, row: { id: 'w', usage: { input: 1000, output: 1000 } } }
  );
  assert.ok(estimated.costUsd > 0);
  assert.equal(estimated.costSource, 'estimated');
});

test('share: timestamp and signature headers match the contract vector', () => {
  const key = { id: '11111111-1111-4111-8111-111111111111', secret: 'a'.repeat(64) };
  const timestamp = '1700000000';
  const body = '{"schema":1,"id":"run-1"}';
  const headers = share.headersFor(key, timestamp, body);
  assert.equal(headers['X-Roostr-Key'], key.id);
  assert.equal(headers['X-Roostr-Timestamp'], timestamp);
  assert.equal(headers['X-Roostr-Signature'], 'v1,mLxwbDaq/Fq/BoUSrwnkiUO4/xxMhdQn0GNELJoEIpw=');
  assert.equal(headers['content-type'], 'application/json');
});

test('share: sync posts the contract path, headers and body', async () => {
  let postedId = null;
  const deps = bundle({ fetch: async (url, opts) => {
    assert.equal(url, 'https://roostr.test/api/contribute');
    assert.match(opts.headers['X-Roostr-Signature'], /^v1,/);
    postedId = JSON.parse(opts.body).id;
    return { ok: true, status: 200 };
  } });
  const expected = await share.pendingEnvelopes(deps);
  const res = await share.sync(deps);
  assert.equal(res.sent, 1);
  assert.equal(postedId, expected[0].id);
});

test('share: export prints the exact envelopes sync would send', async () => {
  const deps = bundle();
  const dry = await share.pendingEnvelopes(deps);
  let out = '';
  const code = await share.main(['export'], {
    ...deps,
    stdout: { write: (chunk) => { out += chunk; } },
    stderr: { write: () => {} },
  });
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(out), dry);
});

test('share: private and unprivate are persisted and the id is validated', async () => {
  const one = share.setPrivate('run-x', true);
  assert.equal(one.private, true);
  assert.equal(share.readState(share.shareStatePath()).private.includes('run-x'), true);
  share.setPrivate('run-x', false);
  assert.equal(share.readState(share.shareStatePath()).private.includes('run-x'), false);
  assert.throws(() => share.setPrivate('../bad', true), /bad run id/);
});

test('share: enable and disable flip the stored mode atomically', async () => {
  config.saveConfig({ ...config.defaultConfig(), share: { mode: 'on', url: 'https://roostr.mando.works' } });
  process.env.ROOSTR_SHARE = 'off';
  const write = () => {};
  assert.equal(await share.main(['disable'], { stdout: { write }, stderr: { write } }), 0);
  assert.equal(config.loadRaw(config.configPath()).config.share.mode, 'off');
  const before = config.loadRaw(config.configPath()).config.share.mode;
  assert.equal(before, 'off');
  assert.equal(await share.main(['enable'], { stdout: { write }, stderr: { write } }), 0);
  assert.equal(config.loadRaw(config.configPath()).config.share.mode, 'on');
  assert.equal(config.loadConfig().config.share.mode, 'off');
});

test('share: unknown subcommand and bad private usage return 2, never throw', async () => {
  const out = { write: () => {} };
  assert.equal(await share.main(['nope'], { stdout: out, stderr: out }), 2);
  assert.equal(await share.main(['private'], { stdout: out, stderr: out }), 2);
});

test('share: status without a key does not mint one', () => {
  const deps = bundle();
  const payload = share.statusPayload(deps);
  assert.equal(payload.keyId, null);
  assert.equal(fs.existsSync(deps.keyFile), false);
  assert.equal(payload.mode, 'on');
  assert.equal(payload.private, 0);
  assert.equal(payload.pending, 1);
  assert.equal(payload.lastError, null);
});

test('share: enable rotates legacy key (secret === id) and prints sample anonymized envelope', async () => {
  const keyFile = share.keyPath();
  const legacyId = '11111111-1111-4111-8111-111111111111';
  fs.mkdirSync(path.dirname(keyFile), { recursive: true });
  fs.writeFileSync(keyFile, JSON.stringify({ id: legacyId, secret: legacyId, createdAt: '2026-01-01T00:00:00.000Z' }));

  const out = [];
  const err = [];
  const code = await share.main(['enable'], {
    stdout: { write: (s) => out.push(s) },
    stderr: { write: (s) => err.push(s) },
  });
  assert.equal(code, 0);
  assert.deepEqual(err, []);
  const text = out.join('');
  assert.match(text, /share: on/);
  assert.match(text, /rotated legacy key secret/);
  assert.match(text, /sample envelope:/);
  assert.equal(text.includes('"taskLabel"'), false);

  const updated = share.loadKey({ create: false }).key;
  assert.equal(updated.id, legacyId);
  assert.notEqual(updated.secret, legacyId);
  assert.match(updated.secret, /^[0-9a-f]{64}$/);
});

test('share: status masks keySecret in human and --json output and never leaks plaintext', async () => {
  const deps = bundle();
  const key = {
    id: '22222222-2222-4222-8222-222222222222',
    secret: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  fs.mkdirSync(path.dirname(deps.keyFile), { recursive: true });
  fs.writeFileSync(deps.keyFile, JSON.stringify(key));

  const humanOut = [];
  const codeHuman = await share.main(['status'], {
    ...deps,
    stdout: { write: (s) => humanOut.push(s) },
    stderr: { write: () => {} },
  });
  assert.equal(codeHuman, 0);
  const humanText = humanOut.join('');
  assert.equal(humanText.includes(key.secret), false);
  assert.match(humanText, /key secret: ••••cdef/);

  const jsonOut = [];
  const codeJson = await share.main(['status', '--json'], {
    ...deps,
    stdout: { write: (s) => jsonOut.push(s) },
    stderr: { write: () => {} },
  });
  assert.equal(codeJson, 0);
  const parsed = JSON.parse(jsonOut.join(''));
  assert.equal(parsed.keySecret, '••••cdef');
  assert.equal(parsed.hasKeySecret, true);
  assert.equal(jsonOut.join('').includes(key.secret), false);

  fs.writeFileSync(deps.keyFile, JSON.stringify({ ...key, secret: 'short' }));
  const shortOut = [];
  await share.main(['status'], {
    ...deps,
    stdout: { write: (s) => shortOut.push(s) },
    stderr: { write: () => {} },
  });
  assert.equal(shortOut.join('').includes('short'), false);
  assert.match(shortOut.join(''), /key secret: ••••\n/);
});

test('share: --help states sharing is opt-in and off by default', async () => {
  const out = [];
  const code = await share.main(['--help'], {
    stdout: { write: (s) => out.push(s) },
    stderr: { write: () => {} },
  });
  assert.equal(code, 0);
  const text = out.join('');
  assert.match(text, /opt-in/i);
  assert.match(text, /off by default/i);
  assert.doesNotMatch(text, /opt-out/i);
});

test('share: envelopeFor does not fall back to recommendedTool when tool is missing', () => {
  const spawn = run('missing tool', { tool: null, recommendedTool: 'agy' });
  const envl = share.envelopeFor(spawn, end(spawn), { host: 'test-host' });
  assert.equal(envl.tool, 'unknown');
});

'use strict';
const { test, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('node:crypto');
const webhooks = require('../src/webhooks');
const daemon = require('../src/daemon');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-webhook-'));
let seq = 0;
function tmpFile(name) {
  return path.join(tmpRoot, `${name}-${++seq}`);
}

beforeEach(() => {
  webhooks.reset();
  daemon.resetBreakerStatus();
});

after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

// A deps bundle that never sleeps and never touches the network unless a test
// supplies its own fetch.
function deps(overrides = {}) {
  return {
    url: 'https://relay.test/hook',
    secret: 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw',
    host: 'ovh',
    env: {},
    now: () => 1700000000000,
    sleep: async () => {},
    deadLetter: tmpFile('dead'),
    fetch: async () => ({ ok: true, status: 204 }),
    ...overrides,
  };
}

test('envelope: contract shape, derived kind, null meters and validated checks', () => {
  const env = webhooks.envelope({ event: 'worker.blocked', worker_id: 'w1', status: 'blocked', note: 'needs a key' }, { now: 1700000000000 });
  const keys = Object.keys(env);
  assert.deepEqual(keys.slice(0, 7), ['id', 'spec_version', 'host', 'kind', 'event', 'severity', 'at']);
  assert.equal(env.spec_version, '1');
  assert.equal(env.kind, 'worker');
  assert.equal(env.event, 'worker.blocked');
  assert.equal(env.severity, 'action');
  assert.equal(env.status, 'blocked');
  assert.equal(env.tokens, null);
  assert.equal(env.cost, null);
  assert.match(env.id, /^[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.equal(new Date(env.at).toISOString(), env.at);

  const withChecks = webhooks.envelope({
    event: 'gate.result',
    verdict: 'fail',
    checks: [{ name: 'unit', verdict: 'fail', exit_code: 1, evidence_ref: 'log:1' }],
    tokens: { v: 120, provenance: 'reported' },
  });
  assert.equal(withChecks.checks[0].name, 'unit');
  assert.equal(withChecks.checks[0].exit_code, 1);
  assert.deepEqual(withChecks.tokens, { v: 120, provenance: 'reported' });

  assert.throws(() => webhooks.envelope({ event: 'nope.nope' }), /unknown event/);
  assert.throws(() => webhooks.envelope({ event: 'worker.done', status: 'bogus' }), /unknown status/);
  assert.throws(() => webhooks.envelope({ event: 'worker.done', tokens: { v: 1, provenance: 'guessed' } }), /provenance/);
  assert.throws(() => webhooks.envelope({ event: 'gate.result', checks: [{ name: 'x', verdict: 'maybe' }] }), /verdict/);
});

test('envelope: ids are ULID-like and monotonic inside one millisecond', () => {
  const now = 1700000000000;
  const ids = Array.from({ length: 50 }, () => webhooks.envelope({ event: 'worker.done' }, { now }).id);
  assert.equal(new Set(ids).size, 50);
  for (const id of ids) assert.match(id, /^[0-9A-HJKMNP-TV-Z]{26}$/);
  assert.ok(ids.slice(1).every((id, i) => id > ids[i]));
});

test('sign: Standard Webhooks v1 vector', () => {
  const id = 'msg_p5jXN8AQM9LWM0D4loKWxJek';
  const timestamp = '1614265330';
  const body = '{"test": 2432232314}';
  const expected = 'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=';
  assert.equal(
    webhooks.sign('whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw', id, timestamp, body),
    expected
  );
  const raw = crypto.createHmac('sha256', 'plain-secret').update(`${id}.${timestamp}.${body}`).digest('base64');
  assert.equal(webhooks.sign('plain-secret', id, timestamp, body), `v1,${raw}`);
});

test('emit: id and body stay stable across retries and headers are signed', async () => {
  const calls = [];
  const d = deps({
    fetch: async (url, opts) => {
      calls.push({ url, opts });
      return calls.length < 3 ? { ok: false, status: 503 } : { ok: true, status: 200 };
    },
  });
  const res = await webhooks.emit('worker.spawned', { worker_id: 'w9', task: 'T1' }, d);
  assert.equal(res.ok, true);
  assert.equal(res.attempts, 3);
  assert.equal(calls.length, 3);
  assert.equal(new Set(calls.map((c) => c.opts.headers['webhook-id'])).size, 1);
  assert.equal(new Set(calls.map((c) => c.opts.body)).size, 1);
  const body = JSON.parse(calls[0].opts.body);
  assert.equal(calls[0].opts.headers['webhook-id'], body.id);
  const ts = calls[0].opts.headers['webhook-timestamp'];
  assert.match(ts, /^\d+$/);
  assert.equal(
    calls[0].opts.headers['webhook-signature'],
    webhooks.sign(d.secret, body.id, ts, calls[0].opts.body)
  );
  assert.equal(res.id, body.id);
});

test('severity gating: defaults route events and the floor drops the rest', async () => {
  assert.equal(webhooks.envelope({ event: 'worker.heartbeat' }).severity, 'info');
  assert.equal(webhooks.envelope({ event: 'worker.blocked' }).severity, 'action');
  assert.equal(webhooks.envelope({ event: 'pool.low' }).severity, 'critical');
  assert.equal(webhooks.envelope({ event: 'worker.done' }).severity, 'notice');
  assert.equal(webhooks.envelope({ event: 'worker.done', severity: 'critical' }).severity, 'critical');

  let calls = 0;
  const d = deps({ minSeverity: 'notice', fetch: async () => { calls++; return { ok: true, status: 204 }; } });
  const low = await webhooks.emit('worker.spawned', { worker_id: 'a' }, d);
  assert.equal(low.skipped, true);
  assert.equal(low.reason, 'below-min-severity');
  const high = await webhooks.emit('worker.done', { worker_id: 'a' }, d);
  assert.equal(high.ok, true);
  assert.equal(calls, 1);
});

test('rate bucket: burst 20 per host then refusal', async () => {
  let calls = 0;
  const d = deps({ fetch: async () => { calls++; return { ok: true, status: 204 }; } });
  for (let i = 0; i < 20; i++) {
    const res = await webhooks.emit('worker.spawned', { worker_id: `w${i}` }, d);
    assert.equal(res.ok, true, `attempt ${i}`);
  }
  const refused = await webhooks.emit('worker.spawned', { worker_id: 'w20' }, d);
  assert.equal(refused.ok, false);
  assert.equal(refused.skipped, true);
  assert.equal(refused.reason, 'rate-limited');
  assert.equal(calls, 20);

  // A different host has its own bucket.
  const other = await webhooks.emit('worker.spawned', { worker_id: 'w21' }, deps({ host: 'mac', fetch: async () => { calls++; return { ok: true, status: 204 }; } }));
  assert.equal(other.ok, true);
  assert.equal(calls, 21);
});

test('rate bucket refills at one token per second', async () => {
  let now = 1700000000000;
  let calls = 0;
  const d = deps({ now: () => now, fetch: async () => { calls++; return { ok: true, status: 204 }; } });
  for (let i = 0; i < 20; i++) await webhooks.emit('worker.spawned', { worker_id: `r${i}` }, d);
  assert.equal((await webhooks.emit('worker.spawned', { worker_id: 'r20' }, d)).reason, 'rate-limited');
  now += 1000;
  assert.equal((await webhooks.emit('worker.spawned', { worker_id: 'r21' }, d)).ok, true);
  assert.equal(calls, 21);
});

test('heartbeat coalescing: one per worker per 30 s', async () => {
  let now = 1700000000000;
  let calls = 0;
  const d = deps({ now: () => now, fetch: async () => { calls++; return { ok: true, status: 204 }; } });
  assert.equal((await webhooks.emit('worker.heartbeat', { worker_id: 'w1' }, d)).ok, true);
  now += 29000;
  const second = await webhooks.emit('worker.heartbeat', { worker_id: 'w1' }, d);
  assert.equal(second.skipped, true);
  assert.equal(second.reason, 'coalesced');
  // Another worker is independent.
  assert.equal((await webhooks.emit('worker.heartbeat', { worker_id: 'w2' }, d)).ok, true);
  now += 1000;
  assert.equal((await webhooks.emit('worker.heartbeat', { worker_id: 'w1' }, d)).ok, true);
  assert.equal(calls, 3);
});

test('dedupe: a repeated id inside 24 h is skipped, after 24 h it is sent', async () => {
  let now = 1700000000000;
  let calls = 0;
  const d = deps({ now: () => now, fetch: async () => { calls++; return { ok: true, status: 204 }; } });
  const input = { id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', worker_id: 'w1' };
  assert.equal((await webhooks.emit('worker.done', input, d)).ok, true);
  const again = await webhooks.emit('worker.done', input, d);
  assert.equal(again.skipped, true);
  assert.equal(again.reason, 'duplicate');
  assert.equal(calls, 1);
  now += 24 * 60 * 60 * 1000 + 1;
  assert.equal((await webhooks.emit('worker.done', input, d)).ok, true);
  assert.equal(calls, 2);
});

test('retry ladder: 5xx walks every rung then writes one dead letter', async () => {
  const sleeps = [];
  const dead = tmpFile('dead-ladder');
  let calls = 0;
  const d = deps({
    deadLetter: dead,
    sleep: async (ms) => { sleeps.push(ms); },
    fetch: async () => { calls++; return { ok: false, status: 500 }; },
  });
  const res = await webhooks.emit('gate.result', { verdict: 'fail', checks: [{ name: 'unit', verdict: 'fail' }] }, d);
  assert.equal(res.ok, false);
  assert.equal(res.attempts, 7);
  assert.equal(calls, 7);
  assert.deepEqual(sleeps, [1000, 5000, 30000, 120000, 600000, 1800000]);
  const lines = fs.readFileSync(dead, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.id, res.id);
  assert.equal(entry.attempts, 7);
  assert.equal(entry.envelope.id, res.id);
  assert.equal(fs.statSync(dead).mode & 0o777, 0o600);
});

test('retry ladder: a terminal 4xx stops at once, 408 and 429 retry', async () => {
  let calls = 0;
  const d400 = deps({ fetch: async () => { calls++; return { ok: false, status: 400 }; } });
  const res = await webhooks.emit('worker.done', { worker_id: 'a' }, d400);
  assert.equal(res.attempts, 1);
  assert.equal(calls, 1);
  assert.equal(res.status, 400);

  calls = 0;
  const seqStatus = [408, 429, 200];
  const dRetry = deps({ fetch: async () => { const status = seqStatus[calls++]; return { ok: status === 200, status }; } });
  const retried = await webhooks.emit('worker.done', { worker_id: 'b' }, dRetry);
  assert.equal(retried.ok, true);
  assert.equal(retried.attempts, 3);
});

test('dead letter: unwritable path still resolves with an error', async () => {
  const d = deps({ deadLetter: path.join(tmpRoot, 'missing', 'dir', 'dead.jsonl'), fetch: async () => { throw new Error('offline'); } });
  const res = await webhooks.emit('worker.failed', { worker_id: 'a' }, d);
  assert.equal(res.ok, false);
  assert.equal(res.attempts, 7);
  assert.equal(res.error, 'offline');
  assert.equal(res.deadLetter.written, true);
});

test('disable switch and missing configuration skip before fetch', async () => {
  let calls = 0;
  const counting = async () => { calls++; return { ok: true, status: 200 }; };
  const disabled = await webhooks.emit('worker.done', {}, deps({ disabled: true, fetch: counting }));
  assert.equal(disabled.skipped, true);
  assert.equal(disabled.reason, 'disabled');
  const viaEnv = await webhooks.emit('worker.done', {}, deps({ env: { ROOSTR_WEBHOOK_DISABLED: '1' }, fetch: counting }));
  assert.equal(viaEnv.reason, 'disabled');
  const noUrl = await webhooks.emit('worker.done', {}, deps({ url: '', fetch: counting }));
  assert.equal(noUrl.reason, 'not-configured');
  const noSecret = await webhooks.emit('worker.done', {}, deps({ secret: '', fetch: counting }));
  assert.equal(noSecret.reason, 'not-configured');
  assert.equal(calls, 0);
});

test('secret file: read, trimmed, and flagged when permissive', async () => {
  const okFile = tmpFile('secret-ok');
  fs.writeFileSync(okFile, 'file-secret\n', { mode: 0o600 });
  fs.chmodSync(okFile, 0o600);
  const read = webhooks.readSecret({ secretFile: okFile }, {});
  assert.equal(read.secret, 'file-secret');
  assert.deepEqual(read.warnings, []);

  const loose = tmpFile('secret-loose');
  fs.writeFileSync(loose, 'loose-secret\n', { mode: 0o644 });
  fs.chmodSync(loose, 0o644);
  const warned = webhooks.readSecret({ secretFile: loose }, {});
  assert.equal(warned.secret, 'loose-secret');
  assert.ok(warned.warnings.includes('secret-file-permissive'));

  const missing = webhooks.readSecret({ secretFile: path.join(tmpRoot, 'nope') }, {});
  assert.equal(missing.reason, 'secret-unreadable');
});

test('env configuration is honoured when deps omit it', async () => {
  let headers = null;
  const d = deps({
    url: undefined,
    secret: undefined,
    host: undefined,
    env: { ROOSTR_WEBHOOK_URL: 'https://env.test/hook', ROOSTR_WEBHOOK_SECRET: 'env-secret', ROOSTR_WEBHOOK_HOST: 'mac' },
    fetch: async (url, opts) => { headers = { url, ...opts.headers }; return { ok: true, status: 200 }; },
  });
  const res = await webhooks.emit('worker.done', { worker_id: 'a' }, d);
  assert.equal(res.ok, true);
  assert.equal(headers.url, 'https://env.test/hook');
  assert.equal(res.envelope.host, 'mac');
  assert.equal(headers['webhook-signature'], webhooks.sign('env-secret', res.id, headers['webhook-timestamp'], JSON.stringify(res.envelope)));
});

test('emit never throws: bad event, bad fetch, bad severity', async () => {
  const badEvent = await webhooks.emit('bogus.event', {}, deps());
  assert.equal(badEvent.ok, false);
  assert.match(badEvent.error, /unknown event/);
  const badSeverity = await webhooks.emit('worker.done', {}, deps({ minSeverity: 'loud' }));
  assert.match(badSeverity.error, /unknown min severity/);
  const threw = await webhooks.emit('worker.done', {}, deps({ fetch: async () => { throw new Error('boom'); } }));
  assert.equal(threw.ok, false);
  assert.equal(threw.error, 'boom');
});

// -----------------------------------------------------------------------------
// daemon lifecycle
// -----------------------------------------------------------------------------

function recorder() {
  const seen = [];
  return {
    seen,
    emit: (event, input, options) => { seen.push({ event, input, options }); return Promise.resolve({ ok: true }); },
  };
}

test('daemon: processEvent emits worker transitions and heartbeats', () => {
  const rec = recorder();
  const stateFile = tmpFile('d-state');
  const dState = daemon.createInitialState();
  const options = { stateFile, emit: rec.emit };

  daemon.processEvent(dState, { pane: 'w1', status: 'working', at: 1000 }, options);
  daemon.processEvent(dState, { pane: 'w1', status: 'blocked', at: 2000 }, options);
  daemon.processEvent(dState, { pane: 'w1', status: 'done', at: 3000 }, options);
  daemon.processEvent(dState, { pane: 'w2', status: 'failed', at: 4000 }, options);
  daemon.processEvent(dState, { pane: 'w3', status: 'idle', at: 5000 }, options);
  // Duplicate delivery emits nothing.
  daemon.processEvent(dState, { pane: 'w3', status: 'idle', at: 6000 }, options);

  assert.deepEqual(rec.seen.map((s) => s.event), [
    'worker.heartbeat',
    'worker.blocked',
    'worker.done',
    'worker.failed',
    'desk.idle',
  ]);
  assert.equal(rec.seen[1].input.status, 'blocked');
  assert.equal(rec.seen[1].input.pane_id, 'w1');
  assert.equal(rec.seen[1].input.worker_id, 'w1');
});

test('daemon: executePlan emits spawned and heartbeat on success, failed on error', async () => {
  const rec = recorder();
  const plan = {
    approved: true,
    tasks: [{ id: 'T1', title: 'ship it', tier: 'fast', kind: 'docs' }],
  };
  const crew = { tiers: { fast: { model: 'm1', effort: 'low', tool: 'opencode' } } };

  const good = await daemon.executePlan(plan, crew, {
    recordLedger: false,
    emit: rec.emit,
    spawn: true,
    spawnHeadless: async () => ({ id: 'worker-1', pid: 10 }),
  });
  assert.equal(good.dispatches[0].spawned, true);
  assert.deepEqual(rec.seen.map((s) => s.event), ['worker.spawned', 'worker.heartbeat']);
  assert.equal(rec.seen[0].input.agent, 'opencode');
  assert.equal(rec.seen[0].input.model, 'm1');

  rec.seen.length = 0;
  const bad = await daemon.executePlan(plan, crew, {
    recordLedger: false,
    emit: rec.emit,
    spawn: true,
    spawnHeadless: async () => ({ error: 'no binary' }),
  });
  assert.equal(bad.dispatches[0].spawned, false);
  assert.deepEqual(rec.seen.map((s) => s.event), ['worker.failed']);
  assert.equal(rec.seen[0].input.status, 'failed');
  assert.equal(rec.seen[0].input.note, 'no binary');
});

test('daemon: a throwing emit never fails a spawn, decision or gate', async () => {
  const plan = { approved: true, tasks: [{ id: 'T1', title: 'x', tier: 'fast' }] };
  const crew = { tiers: { fast: { model: 'm', effort: 'low' } } };
  const res = await daemon.executePlan(plan, crew, {
    recordLedger: false,
    spawn: true,
    spawnHeadless: async () => ({ id: 'w1', pid: 1 }),
    emit: () => { throw new Error('emitter down'); },
  });
  assert.equal(res.dispatches[0].spawned, true);
  assert.equal(daemon.evaluateCircuitBreakers(0.9, 0.5, { emit: () => { throw new Error('x'); } }).status, 'throttle');
  assert.doesNotThrow(() => daemon.emitGateResult({ name: 'unit', verdict: 'pass' }, { emit: () => { throw new Error('x'); } }));
});

test('daemon: gate, acceptance and backup helpers build their event shapes', () => {
  const rec = recorder();
  daemon.emitGateResult({ name: 'unit', verdict: 'pass', task: 'T1', exit_code: 0 }, { emit: rec.emit });
  daemon.emitGateResult({ name: 'unit', verdict: 'fail', task: 'T1', exit_code: 1, evidence_ref: 'log:9' }, { emit: rec.emit });
  daemon.emitAcceptanceVerdict({ verdict: 'NO-GO', task: 'T1', evidence_ref: 'report.md' }, { emit: rec.emit });
  daemon.emitBackupResult([{ label: 'main', status: 'saved' }, { label: 'web', status: 'error' }], { emit: rec.emit });

  assert.equal(rec.seen[0].event, 'gate.result');
  assert.equal(rec.seen[0].input.checks[0].verdict, 'pass');
  assert.equal(rec.seen[0].input.severity, 'notice');
  assert.equal(rec.seen[1].input.severity, 'action');
  assert.equal(rec.seen[1].input.evidence_ref, 'log:9');
  assert.equal(rec.seen[2].event, 'acceptance.verdict');
  assert.equal(rec.seen[2].input.verdict, 'NO-GO');
  assert.equal(rec.seen[3].event, 'backup.result');
  assert.equal(rec.seen[3].input.checks[1].verdict, 'fail');
  assert.equal(rec.seen[3].input.severity, 'action');
});

test('daemon: pool.low fires only on the crossing and uses the existing thresholds', () => {
  const rec = recorder();
  assert.equal(daemon.evaluateCircuitBreakers(0.5, 0.5, { emit: rec.emit }).status, 'normal');
  assert.equal(rec.seen.length, 0);
  assert.equal(daemon.evaluateCircuitBreakers(0.85, 0.5, { emit: rec.emit }).status, 'throttle');
  assert.equal(rec.seen.length, 1);
  assert.equal(rec.seen[0].event, 'pool.low');
  assert.equal(rec.seen[0].input.severity, 'action');
  // Still throttled: no second emission.
  daemon.evaluateCircuitBreakers(0.86, 0.5, { emit: rec.emit });
  assert.equal(rec.seen.length, 1);
  assert.equal(daemon.evaluateCircuitBreakers(0.9, 0.1, { emit: rec.emit }).status, 'pause');
  assert.equal(rec.seen[1].event, 'pool.low');
  assert.equal(rec.seen[1].input.severity, 'critical');
});

// -----------------------------------------------------------------------------
// CLI
// -----------------------------------------------------------------------------

function sink() {
  const chunks = [];
  return { chunks, write: (s) => chunks.push(s), text: () => chunks.join('') };
}

test('cli webhook test: prints status, attempts and id', async () => {
  const out = sink();
  const err = sink();
  const res = await webhooks.mainWebhook(['test'], {
    stdout: out,
    stderr: err,
    emit: async (event, input, options) => ({
      ok: false, id: '01ARZ3NDEKTSV4RRFFQ69G5FAV', attempts: 7, status: 500, event, input, options,
    }),
  });
  assert.equal(res, 1);
  assert.match(out.text(), /webhook test: failed status=500 attempts=7 id=01ARZ3NDEKTSV4RRFFQ69G5FAV/);

  const okOut = sink();
  const ok = await webhooks.mainWebhook(['test', '--json'], {
    stdout: okOut,
    emit: async () => ({ ok: true, id: 'id-1', attempts: 1, status: 204 }),
  });
  assert.equal(ok, 0);
  assert.deepEqual(JSON.parse(okOut.text()), { ok: true, skipped: false, reason: null, status: 204, attempts: 1, id: 'id-1' });

  const skippedOut = sink();
  const skipped = await webhooks.mainWebhook(['test'], {
    stdout: skippedOut,
    emit: async () => ({ ok: false, id: 'id-2', attempts: 0, skipped: true, reason: 'not-configured' }),
  });
  assert.equal(skipped, 1);
  assert.match(skippedOut.text(), /skipped reason=not-configured/);
});

test('cli webhook status: reports configuration and the last five dead letters', async () => {
  const dead = tmpFile('dead-status');
  const rows = Array.from({ length: 7 }, (_, i) => ({ at: `2026-01-0${i + 1}T00:00:00.000Z`, id: `id-${i}`, event: 'worker.done', attempts: 7, last_status: 500, error: 'http 500' }));
  fs.writeFileSync(dead, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');

  const out = sink();
  const res = await webhooks.mainWebhook(['status', '--json'], {
    stdout: out,
    env: { ROOSTR_WEBHOOK_URL: 'https://relay.test/hook', ROOSTR_WEBHOOK_SECRET: 's', ROOSTR_WEBHOOK_HOST: 'mac' },
    deadLetter: dead,
  });
  assert.equal(res, 0);
  const data = JSON.parse(out.text());
  assert.equal(data.configured, true);
  assert.equal(data.host, 'mac');
  assert.equal(data.deadLetter.count, 7);
  assert.equal(data.recent.length, 5);
  assert.equal(data.recent[0].id, 'id-6');

  const textOut = sink();
  assert.equal(await webhooks.mainWebhook(['status'], { stdout: textOut, env: {}, deadLetter: dead }), 0);
  assert.match(textOut.text(), /configured: no/);
  assert.match(textOut.text(), /dead-letter: 7 entries/);
  assert.equal(textOut.text().trim().split('\n').filter((l) => l.startsWith('  ')).length, 5);
});

test('cli webhook: unknown subcommand and help', async () => {
  const err = sink();
  assert.equal(await webhooks.mainWebhook(['nope'], { stderr: err, stdout: sink() }), 2);
  assert.match(err.text(), /unknown subcommand nope/);
  const out = sink();
  assert.equal(await webhooks.mainWebhook(['--help'], { stdout: out }), 0);
  assert.match(out.text(), /roostr webhook test/);
});

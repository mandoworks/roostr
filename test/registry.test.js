'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const registry = require('../src/registry');

const NOW = Date.parse('2026-11-17T10:00:00.000Z');
const iso = (ms) => new Date(ms).toISOString();

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-registry-'));
const dir = path.join(root, 'state');
const tokenDir = path.join(root, 'tokens');
const closedDir = path.join(root, 'closed');

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('registerWorker: generates an id, stamps the record, persists an array with mode 0600', () => {
  const rec = registry.registerWorker({
    owner: 'hermita',
    host: 'ovh',
    task: 'ship the registry',
    kind: 'opencode',
    pid: 4242,
    command: 'opencode run ship',
    rssKb: 123456,
    state: 'working',
  }, { dir, now: NOW });

  assert.ok(rec.id.startsWith('opencode-'), `id ${rec.id}`);
  assert.equal(rec.owner, 'hermita');
  assert.equal(rec.host, 'ovh');
  assert.equal(rec.task, 'ship the registry');
  assert.equal(rec.kind, 'opencode');
  assert.equal(rec.pid, 4242);
  assert.equal(rec.rssKb, 123456);
  assert.equal(rec.state, 'working');
  assert.equal(rec.mode, 'headless');
  assert.equal(rec.source, 'reported');
  assert.equal(rec.startedAt, iso(NOW));
  assert.equal(rec.lastHeartbeat, iso(NOW));
  assert.equal(rec.updatedAt, iso(NOW));

  const file = path.join(dir, 'registry.json');
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(Array.isArray(parsed));
  assert.equal(parsed.length, 1);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('registerWorker: explicit id, re-register preserves startedAt, validates state and mode', () => {
  const first = registry.registerWorker({ id: 'fixed-w1', owner: 'hermita', kind: 'claude' }, { dir, now: NOW });
  assert.equal(first.id, 'fixed-w1');
  assert.equal(first.mode, 'headless');

  const later = NOW + 60000;
  const again = registry.registerWorker({ id: 'fixed-w1', state: 'idle' }, { dir, now: later });
  assert.equal(again.startedAt, iso(NOW));
  assert.equal(again.state, 'idle');
  assert.equal(again.owner, 'hermita');
  assert.equal(again.updatedAt, iso(later));

  assert.throws(() => registry.registerWorker({ state: 'nope' }, { dir }), /invalid state/);
  assert.throws(() => registry.registerWorker({ mode: 'weird' }, { dir }), /invalid mode/);
});

test('updateStatus: patches the allowed fields, refreshes stamps, rejects unknown ids and bad states', () => {
  const rec = registry.registerWorker({ id: 'upd-1', kind: 'opencode' }, { dir, now: NOW });
  const later = NOW + 5000;
  const updated = registry.updateStatus(rec.id, {
    state: 'done',
    task: 'finished',
    session: 'ses_abc',
    rssKb: '2048',
    pid: '999',
    command: 'opencode run done',
    ignored: 'nope',
  }, { dir, now: later });

  assert.equal(updated.state, 'done');
  assert.equal(updated.task, 'finished');
  assert.equal(updated.session, 'ses_abc');
  assert.equal(updated.rssKb, 2048);
  assert.equal(updated.pid, 999);
  assert.equal(updated.command, 'opencode run done');
  assert.equal(updated.lastHeartbeat, iso(later));
  assert.equal(updated.updatedAt, iso(later));
  assert.equal(updated.ignored, undefined);

  assert.equal(registry.updateStatus('missing-worker', { state: 'done' }, { dir }), null);
  assert.throws(() => registry.updateStatus(rec.id, { state: 'bogus' }, { dir }), /invalid state/);
});

test('orchestrator mode: role orchestrator coerces headless, explicit orchestrator is valid, workers stay headless, name persists and patches', () => {
  const orchDir = path.join(root, 'orchestrator-mode');

  const coerced = registry.registerWorker({ id: 'orch-headless', role: 'orchestrator', mode: 'headless' }, { dir: orchDir, now: NOW });
  assert.equal(coerced.mode, 'orchestrator', 'a stored headless orchestrator becomes orchestrator');

  const implicit = registry.registerWorker({ id: 'orch-implicit', role: 'orchestrator' }, { dir: orchDir, now: NOW });
  assert.equal(implicit.mode, 'orchestrator', 'a missing mode on an orchestrator becomes orchestrator');

  const explicit = registry.registerWorker({ id: 'orch-pane', role: 'orchestrator', mode: 'orchestrator' }, { dir: orchDir, now: NOW });
  assert.equal(explicit.mode, 'orchestrator');

  const pane = registry.registerWorker({ id: 'orch-live-pane', role: 'orchestrator', mode: 'pane' }, { dir: orchDir, now: NOW });
  assert.equal(pane.mode, 'pane', 'a live Herdr pane orchestrator keeps pane');

  const worker = registry.registerWorker({ id: 'worker-headless', role: 'worker', mode: 'headless' }, { dir: orchDir, now: NOW });
  assert.equal(worker.mode, 'headless', 'workers stay headless');
  const workerNoMode = registry.registerWorker({ id: 'worker-no-mode', role: 'worker' }, { dir: orchDir, now: NOW });
  assert.equal(workerNoMode.mode, 'headless');

  const named = registry.registerWorker({ id: 'notshown', name: 'mateo', role: 'worker' }, { dir: orchDir, now: NOW });
  assert.equal(named.name, 'mateo');
  const stored = registry.getWorker('notshown', { dir: orchDir });
  assert.equal(stored.name, 'mateo');

  const renamed = registry.updateStatus('notshown', { name: 'diego' }, { dir: orchDir });
  assert.equal(renamed.name, 'diego');
  assert.equal(registry.getWorker('notshown', { dir: orchDir }).name, 'diego');
  const cleared = registry.updateStatus('notshown', { name: '' }, { dir: orchDir });
  assert.equal(cleared.name, null);
});

test('listWorkers and getWorker: stable sorted listing and lookup', () => {
  const listingDir = path.join(root, 'listing');
  registry.registerWorker({ id: 'b-worker', kind: 'claude' }, { dir: listingDir, now: NOW + 1000 });
  registry.registerWorker({ id: 'a-worker', kind: 'claude' }, { dir: listingDir, now: NOW });

  const list = registry.listWorkers({ dir: listingDir });
  assert.deepEqual(list.map((w) => w.id), ['a-worker', 'b-worker']);

  assert.equal(registry.getWorker('a-worker', { dir: listingDir }).id, 'a-worker');
  assert.equal(registry.getWorker('nope', { dir: listingDir }), null);
});

test('tokens: stores only a SHA-256 digest, verifies in constant time, rotates per label', () => {
  const issued = registry.issueToken('hermita', { dir: tokenDir, token: 'super-secret-value', now: NOW });
  assert.equal(issued.label, 'hermita');
  assert.equal(issued.token, 'super-secret-value');
  assert.equal(issued.createdAt, iso(NOW));

  const raw = fs.readFileSync(path.join(tokenDir, 'tokens.json'), 'utf8');
  assert.ok(!raw.includes('super-secret-value'), 'raw token must never be stored');
  assert.match(raw, /"hash":/);
  assert.equal(fs.statSync(path.join(tokenDir, 'tokens.json')).mode & 0o777, 0o600);

  assert.equal(registry.verifyToken('super-secret-value', { dir: tokenDir }), true);
  assert.equal(registry.verifyToken('wrong', { dir: tokenDir }), false);
  assert.equal(registry.verifyToken('', { dir: tokenDir }), false);
  assert.equal(registry.verifyToken(null, { dir: tokenDir }), false);

  // Re-issuing the label rotates the token.
  registry.issueToken('hermita', { dir: tokenDir, token: 'rotated-value', now: NOW + 1 });
  assert.equal(registry.verifyToken('super-secret-value', { dir: tokenDir }), false);
  assert.equal(registry.verifyToken('rotated-value', { dir: tokenDir }), true);
});

test('closed sessions: append then read back the schema, mode 0600', () => {
  const first = registry.appendClosedSession({
    id: 'w1:p1', paneId: 'w1:p1', pid: 42, command: 'opencode run x', model: 'm1',
    ramKb: 100, session: 'ses_1', workspaceId: 'ws1', reason: 'idle-reap',
  }, { dir: closedDir, now: NOW });
  assert.equal(first.at, iso(NOW));
  registry.appendClosedSession({ id: 'w2:p2', reason: 'reap' }, { dir: closedDir, now: NOW + 1 });

  const all = registry.readClosedSessions({ dir: closedDir });
  assert.equal(all.length, 2);
  assert.equal(all[0].at, iso(NOW));
  assert.equal(all[0].paneId, 'w1:p1');
  assert.equal(all[0].ramKb, 100);
  assert.equal(all[0].session, 'ses_1');
  assert.equal(all[0].reason, 'idle-reap');
  assert.equal(all[1].reason, 'reap');
  assert.equal(all[1].paneId, null);

  const file = path.join(closedDir, 'closed-sessions.jsonl');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 2);
});

test('closed sessions: missing file reads as an empty list', () => {
  assert.deepEqual(registry.readClosedSessions({ dir: path.join(root, 'no-such-dir') }), []);
});

test('file resolution: options.dir, options.env and ROOSTR_REGISTRY / ROOSTR_STATE_DIR overrides', () => {
  const envDir = path.join(root, 'env-state');
  assert.equal(registry.registryFile({ env: { ROOSTR_STATE_DIR: envDir } }), path.join(envDir, 'registry.json'));
  assert.equal(registry.tokensFile({ env: { ROOSTR_STATE_DIR: envDir } }), path.join(envDir, 'tokens.json'));
  assert.equal(registry.closedSessionsFile({ env: { ROOSTR_STATE_DIR: envDir } }), path.join(envDir, 'closed-sessions.jsonl'));

  const custom = path.join(root, 'custom-registry.json');
  assert.equal(registry.registryFile({ env: { ROOSTR_REGISTRY: custom } }), custom);
  assert.equal(registry.registryFile({ dir: dir }), path.join(dir, 'registry.json'));
});

test('main: register, status, list and token subcommands via injected io', () => {
  const cliDir = path.join(root, 'cli');
  const io = () => {
    const buf = { out: '', err: '' };
    return {
      buf,
      deps: {
        dir: cliDir,
        stdout: { write: (s) => { buf.out += s; } },
        stderr: { write: (s) => { buf.err += s; } },
      },
    };
  };

  let h = io();
  let code = registry.main(['register', '--id', 'cli-w1', '--owner', 'hermita', '--task', 'x', '--json'], h.deps);
  assert.equal(code, 0, h.buf.err);
  assert.equal(JSON.parse(h.buf.out).id, 'cli-w1');

  h = io();
  code = registry.main(['status', '--id', 'cli-w1', '--state', 'done'], h.deps);
  assert.equal(code, 0, h.buf.err);
  assert.match(h.buf.out, /updated cli-w1 state=done/);

  h = io();
  code = registry.main(['list', '--json'], h.deps);
  assert.equal(code, 0, h.buf.err);
  assert.equal(JSON.parse(h.buf.out).length, 1);

  h = io();
  code = registry.main(['token', '--label', 'board', '--json'], h.deps);
  assert.equal(code, 0, h.buf.err);
  const token = JSON.parse(h.buf.out);
  assert.equal(token.label, 'board');
  assert.ok(token.token);
  assert.equal(registry.verifyToken(token.token, { dir: cliDir }), true);

  // Errors: missing flags exit 2, unknown worker exits 1.
  h = io();
  assert.equal(registry.main(['status', '--id', 'cli-w1'], h.deps), 2);
  assert.match(h.buf.err, /needs --state/);
  h = io();
  assert.equal(registry.main(['status', '--id', 'ghost', '--state', 'done'], h.deps), 1);
  assert.match(h.buf.err, /unknown worker/);
});

test('archive-terminal marks non-archived done and failed workers as archived and prints count', () => {
  const termDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-registry-archive-term-'));
  try {
    const opts = { dir: termDir, now: () => 1_700_000_000_000 };
    registry.registerWorker({ id: 'w-done', owner: 'a', task: 't', state: 'done' }, opts);
    registry.registerWorker({ id: 'w-failed', owner: 'b', task: 't', state: 'failed' }, opts);
    registry.registerWorker({ id: 'w-working', owner: 'c', task: 't', state: 'working' }, opts);
    registry.registerWorker({ id: 'w-already', owner: 'd', task: 't', state: 'done', archived: true }, opts);

    const buf = { out: '', err: '' };
    const code = registry.main(['archive-terminal'], {
      ...opts,
      stdout: { write: (s) => { buf.out += s; } },
      stderr: { write: (s) => { buf.err += s; } },
    });
    assert.equal(code, 0, buf.err);
    assert.match(buf.out, /archived 2 terminal workers/);

    assert.equal(registry.getWorker('w-done', opts).archived, true);
    assert.ok(registry.getWorker('w-done', opts).archivedAt);
    assert.equal(registry.getWorker('w-failed', opts).archived, true);
    assert.equal(registry.getWorker('w-working', opts).archived, false);
    assert.equal(registry.getWorker('w-already', opts).archived, true);

    // Running again archives 0.
    const buf2 = { out: '', err: '' };
    const code2 = registry.main(['archive-terminal', '--json'], {
      ...opts,
      stdout: { write: (s) => { buf2.out += s; } },
      stderr: { write: (s) => { buf2.err += s; } },
    });
    assert.equal(code2, 0, buf2.err);
    assert.equal(JSON.parse(buf2.out).archived, 0);
  } finally {
    fs.rmSync(termDir, { recursive: true, force: true });
  }
});

test('pkg-tui-real-fix: archiveWorker allows archiving orchestrator rows in working or idle state', () => {
  const orchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-registry-archive-orch-'));
  try {
    const opts = { dir: orchDir, now: () => 1_700_000_000_000 };
    registry.registerWorker({ id: 'orch-working', role: 'orchestrator', owner: 'jefa', state: 'working' }, opts);
    registry.registerWorker({ id: 'orch-idle', mode: 'orchestrator', owner: 'jefa2', state: 'idle' }, opts);
    registry.registerWorker({ id: 'worker-working', role: 'worker', owner: 'w', state: 'working' }, opts);

    const archivedWorking = registry.archiveWorker('orch-working', opts);
    assert.equal(archivedWorking.archived, true);
    const archivedIdle = registry.archiveWorker('orch-idle', opts);
    assert.equal(archivedIdle.archived, true);
    assert.throws(() => registry.archiveWorker('worker-working', opts), /cannot archive worker-working while it is working/);
  } finally {
    fs.rmSync(orchDir, { recursive: true, force: true });
  }
});

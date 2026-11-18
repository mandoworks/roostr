'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('node:util');
const crewfile = require('../src/crewfile');
const report = require('../src/report');
const state = require('../src/state');

const execFileAsync = promisify(execFile);

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-security-'));

test.after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('verifySafePath: allows normal files within workspace directory', () => {
  const ws = path.join(tmpRoot, 'safe-workspace');
  fs.mkdirSync(ws, { recursive: true });
  const target = path.join(ws, '.herdr', 'crew.json');
  assert.equal(crewfile.verifySafePath(target, ws), true);
});

test('verifySafePath: rejects relative path escaping workspace directory', () => {
  const ws = path.join(tmpRoot, 'escape-workspace');
  fs.mkdirSync(ws, { recursive: true });
  const target = path.join(ws, '..', 'escaped.json');
  assert.throws(() => {
    crewfile.verifySafePath(target, ws);
  }, /escapes base directory/);
});

test('verifySafePath: rejects symlink pointing outside workspace root', () => {
  const ws = path.join(tmpRoot, 'symlink-workspace');
  const outsideDir = path.join(tmpRoot, 'outside-target');
  fs.mkdirSync(ws, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const linkDir = path.join(ws, '.herdr');
  fs.symlinkSync(outsideDir, linkDir, 'dir');

  const target = path.join(linkDir, 'crew.json');
  assert.throws(() => {
    crewfile.verifySafePath(target, ws);
  }, /escapes base directory/);
});

test('writeCrewJson: writes crew.json securely and rejects symlinked directory escape', () => {
  const ws = path.join(tmpRoot, 'write-workspace');
  fs.mkdirSync(ws, { recursive: true });
  const written = crewfile.writeCrewJson(ws, { name: 'safe-crew' });
  assert.ok(fs.existsSync(written));
  const data = JSON.parse(fs.readFileSync(written, 'utf8'));
  assert.equal(data.name, 'safe-crew');

  const escapeWs = path.join(tmpRoot, 'write-escape-ws');
  const evilDir = path.join(tmpRoot, 'evil-dir');
  fs.mkdirSync(escapeWs, { recursive: true });
  fs.mkdirSync(evilDir, { recursive: true });
  fs.symlinkSync(evilDir, path.join(escapeWs, '.herdr'), 'dir');

  assert.throws(() => {
    crewfile.writeCrewJson(escapeWs, { name: 'evil-crew' });
  }, /escapes base directory/);
});

test('verifyReportPath: permits paths in state directory and rejects outside escapes', () => {
  const stateDir = path.join(tmpRoot, 'state-dir');
  fs.mkdirSync(stateDir, { recursive: true });

  const safeFile = path.join(stateDir, 'w1_p1.json');
  assert.equal(report.verifyReportPath(safeFile, stateDir), true);

  const outsideFile = path.join(tmpRoot, 'other', 'w1_p1.json');
  assert.throws(() => {
    report.verifyReportPath(outsideFile, stateDir);
  }, /symlink or path escape outside allowed root/);

  const symlinkState = path.join(tmpRoot, 'sym-state-dir');
  const outsideEscape = path.join(tmpRoot, 'outside-escape');
  fs.mkdirSync(symlinkState, { recursive: true });
  fs.mkdirSync(outsideEscape, { recursive: true });
  const symlinkChild = path.join(symlinkState, 'sub');
  fs.symlinkSync(outsideEscape, symlinkChild, 'dir');

  assert.throws(() => {
    report.verifyReportPath(path.join(symlinkChild, 'pane.json'), symlinkState);
  }, /symlink or path escape outside allowed root/);
});

test('writeJson: temp names are unique per write, include the pid, and never linger', () => {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'unique-tmp-'));
  const file = path.join(dir, 'pane.json');
  const seen = [];
  const realRename = fs.renameSync;
  fs.renameSync = (from, to) => {
    seen.push({ from, to });
    realRename(from, to);
  };
  try {
    for (let i = 0; i < 5; i++) state.writeJson(file, { i });
  } finally {
    fs.renameSync = realRename;
  }
  const tmps = seen.map((s) => path.basename(s.from));
  assert.equal(new Set(tmps).size, tmps.length, 'every temp name is distinct');
  for (const name of tmps) {
    assert.ok(name.includes(`.${process.pid}.`), 'temp name carries the pid');
    assert.match(name, /\.\d+\.[0-9a-f]{8}\.tmp$/);
  }
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), []);
});

test('validWorkerId: accepts pane and standalone ids, rejects traversal', () => {
  assert.equal(state.validPaneId, state.validWorkerId);
  for (const ok of ['w1:p2', 'w11:pY', 'opencode-1a2b3c-abcdef', 'my_kind-abc', 'w1_p2', 'w1:p2:p3']) {
    assert.equal(state.validWorkerId(ok), true, ok);
  }
  for (const no of ['../x', 'a/b', 'a\\b', '.hidden', '', 'x'.repeat(65), 7, null]) {
    assert.equal(state.validWorkerId(no), false, String(no));
  }
});

test('withFileLock: reclaims a dead or stale lock and times out on a live one', () => {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'lock-'));
  const file = path.join(dir, 'state.json');
  const lock = file + '.lock';

  // Dead holder: pid 0 can never be signalled.
  fs.writeFileSync(lock, JSON.stringify({ pid: 0, at: Date.now() }));
  let ran = 0;
  state.withFileLock(file, () => { ran++; });
  assert.equal(ran, 1);
  assert.equal(fs.existsSync(lock), false, 'lock released');

  // Stale holder: alive pid but older than staleMs.
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() - 60000 }));
  state.withFileLock(file, () => { ran++; }, { staleMs: 1000 });
  assert.equal(ran, 2);

  // Live holder with a fresh lock: the waiter gives up at its timeout.
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
  assert.throws(() => state.withFileLock(file, () => {}, { timeoutMs: 60 }), /timed out waiting for lock/);
  fs.unlinkSync(lock);
});

test('updateJson: read-modify-write across processes loses no increment', async () => {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'update-'));
  const file = path.join(dir, 'counter.json');
  const statePath = require.resolve('../src/state');
  const script = `const s = require(${JSON.stringify(statePath)});`
    + `s.updateJson(${JSON.stringify(file)}, { n: 0 }, (p) => ({ n: (p.n || 0) + 1 }));`;
  await Promise.all(Array.from({ length: 6 }, () => execFileAsync(process.execPath, ['-e', script])));
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).n, 6);
  assert.equal(fs.existsSync(file + '.lock'), false);
});

test('updateJson: falls back when the file is missing and merges when present', () => {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'update-fallback-'));
  const file = path.join(dir, 'doc.json');
  const first = state.updateJson(file, { hits: 0 }, (p) => ({ hits: p.hits + 1 }));
  assert.deepEqual(first, { hits: 1 });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { hits: 1 });
  const second = state.updateJson(file, { hits: 0 }, (p) => ({ ...p, hits: p.hits + 1 }));
  assert.deepEqual(second, { hits: 2 });
});

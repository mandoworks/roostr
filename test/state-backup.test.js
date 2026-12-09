'use strict';
// State backup and restore. A fixture state directory carrying the ledger,
// approvals, registry and task history is snapshotted, credential files are
// left behind, and a restore into an empty state directory reproduces every
// byte. The ledger also keeps more rotation archives than the sampled stores.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const rotate = require('../src/rotate');

const repo = path.join(__dirname, '..');
const script = path.join(repo, 'scripts', 'backup-state.sh');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-state-backup-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const SECRETS = ['tokens.json', 'share.json', 'config.json'];

const sha256 = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

// The script picks its state dir from the env first, so clear every state
// override and pass HOME plus explicit flags per call.
function cleanEnv(extra) {
  const env = { ...process.env, ...extra };
  for (const key of [
    'ROOSTR_STATE_DIR', 'CREW_BOARD_STATE_DIR',
    'ROOSTR_STATE_BACKUP_DIR', 'ROOSTR_STATE_BACKUP_KEEP',
  ]) {
    delete env[key];
  }
  return env;
}

let seq = 0;
function sandbox() {
  const dir = path.join(root, `case-${++seq}`);
  const home = path.join(dir, 'home');
  const state = path.join(home, '.roostr');
  fs.mkdirSync(state, { recursive: true });
  return { dir, home, state, backups: path.join(dir, 'backups') };
}

function run(args, home) {
  return spawnSync('bash', [script, ...args], { encoding: 'utf8', env: cleanEnv({ HOME: home }) });
}

// The state files a backup must copy: four stores, both rotated ledger
// generations, and one rotated usage sample. Secrets are present too.
const STATE_FILES = [
  'approvals.json',
  'closed-sessions.jsonl',
  'decisions.jsonl',
  'orchestration.jsonl',
  'orchestration.jsonl.1',
  'orchestration.jsonl.2',
  'registry.json',
  'usage.jsonl',
  'usage.jsonl.1',
];

function seedState(state) {
  fs.writeFileSync(path.join(state, 'orchestration.jsonl'), '{"event":"spawn","runId":"r1"}\n');
  fs.writeFileSync(path.join(state, 'orchestration.jsonl.1'), '{"event":"spawn","runId":"r0"}\n');
  fs.writeFileSync(path.join(state, 'orchestration.jsonl.2'), '{"event":"spawn","runId":"r-1"}\n');
  fs.writeFileSync(path.join(state, 'approvals.json'), '{"schema":1,"approvals":[]}\n');
  fs.writeFileSync(path.join(state, 'registry.json'), '[{"id":"w1"}]\n');
  fs.writeFileSync(path.join(state, 'closed-sessions.jsonl'), '{"at":"2026-01-01T00:00:00Z","id":"w1"}\n');
  fs.writeFileSync(path.join(state, 'decisions.jsonl'), '{"event":"decision","id":"a1"}\n');
  fs.writeFileSync(path.join(state, 'usage.jsonl'), '{"at":"2026-01-01T00:00:00Z"}\n');
  fs.writeFileSync(path.join(state, 'usage.jsonl.1'), '{"at":"2025-12-31T00:00:00Z"}\n');

  fs.writeFileSync(path.join(state, 'tokens.json'), '[{"token":"do-not-copy"}]\n');
  fs.writeFileSync(path.join(state, 'share.json'), '{"id":"k1","secret":"do-not-copy"}\n');
  fs.writeFileSync(path.join(state, 'config.json'), '{"memory":{"token":"do-not-copy"}}\n');
  fs.writeFileSync(path.join(state, 'notes.txt'), 'not state\n');
}

test('state backup: copies state, skips credentials, restores byte for byte', () => {
  const box = sandbox();
  seedState(box.state);

  const made = run(['--state-dir', box.state, '--dir', box.backups], box.home);
  assert.equal(made.status, 0, made.stderr);

  const snaps = fs.readdirSync(box.backups).filter((name) => name.startsWith('state-')).sort();
  assert.equal(snaps.length, 1);
  const snap = path.join(box.backups, snaps[0]);
  assert.deepEqual(fs.readdirSync(snap).sort(), [...STATE_FILES].sort());
  for (const name of STATE_FILES) {
    assert.equal(sha256(path.join(box.state, name)), sha256(path.join(snap, name)), name);
  }
  for (const name of SECRETS) {
    assert.ok(!fs.existsSync(path.join(snap, name)), `${name} must not be copied`);
  }

  const fresh = path.join(box.dir, 'fresh-home', '.roostr');
  fs.mkdirSync(fresh, { recursive: true });
  const restored = run(['--restore', snap, '--state-dir', fresh], path.join(box.dir, 'fresh-home'));
  assert.equal(restored.status, 0, restored.stderr);

  assert.deepEqual(fs.readdirSync(fresh).sort(), [...STATE_FILES].sort());
  for (const name of STATE_FILES) {
    assert.equal(sha256(path.join(fresh, name)), sha256(path.join(snap, name)), name);
  }
  for (const name of SECRETS) {
    assert.ok(!fs.existsSync(path.join(fresh, name)), `${name} must not be restored`);
  }
});

test('state backup: restore refuses a non-empty state directory without --force', () => {
  const box = sandbox();
  seedState(box.state);
  const made = run(['--state-dir', box.state, '--dir', box.backups], box.home);
  assert.equal(made.status, 0, made.stderr);
  const snapName = fs.readdirSync(box.backups).find((name) => name.startsWith('state-'));
  const snap = path.join(box.backups, snapName);

  const target = path.join(box.dir, 'target');
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'registry.json'), 'keep me\n');

  const refused = run(['--restore', snap, '--state-dir', target], box.home);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /refusing to overwrite/);
  assert.equal(fs.readFileSync(path.join(target, 'registry.json'), 'utf8'), 'keep me\n');
  assert.ok(!fs.existsSync(path.join(target, 'approvals.json')));

  const forced = run(['--restore', snap, '--state-dir', target, '--force'], box.home);
  assert.equal(forced.status, 0, forced.stderr);
  assert.equal(sha256(path.join(target, 'registry.json')), sha256(path.join(snap, 'registry.json')));
  assert.ok(fs.existsSync(path.join(target, 'approvals.json')));
});

test('state backup: keeps only the newest snapshots', () => {
  const box = sandbox();
  seedState(box.state);

  const dests = [];
  for (let i = 0; i < 3; i++) {
    const made = run(['--state-dir', box.state, '--dir', box.backups, '--keep', '2'], box.home);
    assert.equal(made.status, 0, made.stderr);
    dests.push(path.basename(made.stdout.trim()));
  }

  const kept = fs.readdirSync(box.backups).filter((name) => name.startsWith('state-')).sort();
  assert.deepEqual(kept, [...dests].sort().slice(-2));
});

test('state backup: rejects a keep count that is not a positive integer', () => {
  const box = sandbox();
  seedState(box.state);
  const bad = run(['--state-dir', box.state, '--dir', box.backups, '--keep', 'zero'], box.home);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /--keep must be a positive integer/);
});

test('rotate: the ledger keeps more archives than the sampled stores', () => {
  const dir = fs.mkdtempSync(path.join(root, 'rotate-'));
  const ledgerFile = path.join(dir, 'orchestration.jsonl');
  const usageFile = path.join(dir, 'usage.jsonl');

  for (let i = 0; i < 15; i++) {
    fs.writeFileSync(ledgerFile, '{"x":1}\n');
    assert.equal(rotate.maybeRotate(ledgerFile, { maxBytes: 1 }), true);
    fs.writeFileSync(usageFile, '{"x":1}\n');
    assert.equal(rotate.maybeRotate(usageFile, { maxBytes: 1 }), true);
  }

  assert.ok(fs.existsSync(`${ledgerFile}.15`), 'the ledger keeps generation 15');
  assert.ok(!fs.existsSync(`${ledgerFile}.16`), 'the ledger does not keep generation 16');
  assert.ok(fs.existsSync(`${usageFile}.10`), 'usage keeps generation 10');
  assert.ok(!fs.existsSync(`${usageFile}.11`), 'usage prunes generation 11');
});

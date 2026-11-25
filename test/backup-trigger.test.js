'use strict';
// Event backups: the reason tag in the filename, the ten minute debounce, the
// missing container no-op, retention keeping the newest event dump, and the
// detached trigger that runs only for an orchestrator spawn.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const orchestrator = require('../src/orchestrator');

const repo = path.join(__dirname, '..');
const backupScript = path.join(repo, 'scripts', 'backup-web.sh');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-web-event-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

let seq = 0;
const FAKE_DUMP = 'FAKE CUSTOM ARCHIVE\n';

function writeBin(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body);
  fs.chmodSync(file, 0o755);
  return file;
}

// One sandbox per test: its own HOME, backup dir, fake docker and call log.
function sandbox() {
  const dir = path.join(root, `case-${++seq}`);
  const home = path.join(dir, 'home');
  const bin = path.join(dir, 'bin');
  const log = path.join(dir, 'calls.log');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(log, '');

  writeBin(bin, 'docker', `#!/usr/bin/env bash
printf 'docker %s\\n' "$*" >> ${JSON.stringify(log)}
case " $* " in
  *" container inspect "*)
    [ "\${NO_CONTAINER:-0}" = "1" ] && exit 1
    exit 0
    ;;
  *" pg_dump "*)
    [ "\${FAIL_DUMP:-0}" = "1" ] && { echo "dump exploded" >&2; exit 1; }
    printf '${FAKE_DUMP}'
    ;;
  *" pg_restore "*--list*)
    cat >> /dev/null
    printf '; Archive created at fake\\n;\\n1; 1259 16385 TABLE public contributions owner\\n'
    ;;
  *" pg_restore "*)
    cat >> /dev/null
    ;;
esac
exit 0
`);
  writeBin(bin, 'age', `#!/usr/bin/env bash
out=""
prev=""
for arg in "$@"; do
  case "$prev" in
    --output) out="$arg" ;;
  esac
  prev="$arg"
done
cat "\${!#}" > "$out"
`);

  const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` };
  for (const key of Object.keys(env)) {
    if (key.startsWith('ROOSTR_WEB_')) delete env[key];
  }
  return { dir, home, log, env, backups: path.join(home, '.roostr', 'web-backups') };
}

function run(box, args = [], extraEnv = {}) {
  return spawnSync('bash', [backupScript, ...args], {
    cwd: box.dir,
    env: { ...box.env, ...extraEnv },
    encoding: 'utf8',
    timeout: 60 * 1000,
  });
}

function calls(box) {
  return fs.readFileSync(box.log, 'utf8');
}

function dumps(box) {
  if (!fs.existsSync(box.backups)) return [];
  return fs.readdirSync(box.backups).filter((n) => !n.startsWith('.'));
}

function marker(box, minutesAgo) {
  fs.mkdirSync(box.backups, { recursive: true, mode: 0o700 });
  const file = path.join(box.backups, '.last-event');
  fs.writeFileSync(file, 'marker\n');
  const at = new Date(Date.now() - minutesAgo * 60 * 1000);
  fs.utimesSync(file, at, at);
  return file;
}

test('an event reason lands in the filename with one reason log line', () => {
  const box = sandbox();
  const r = run(box, ['--reason', 'orchestrator']);
  assert.equal(r.status, 0, r.stderr);
  const names = dumps(box);
  assert.equal(names.length, 1);
  assert.match(names[0], /^roostr_web-\d{8}T\d{6}Z-orchestrator\.dump$/);
  const reasonLines = r.stderr.split('\n').filter((l) => /reason=/.test(l));
  assert.equal(reasonLines.length, 1, r.stderr);
  assert.match(reasonLines[0], /reason=orchestrator/);
  assert.match(fs.readFileSync(path.join(box.backups, '.last-event'), 'utf8'), /^\d{4}-\d\d-\d\dT/);
});

test('the default reason is scheduled', () => {
  const box = sandbox();
  const r = run(box);
  assert.equal(r.status, 0, r.stderr);
  assert.match(dumps(box)[0], /^roostr_web-\d{8}T\d{6}Z-scheduled\.dump$/);
});

test('an unsafe reason is reduced to a filename slug', () => {
  const box = sandbox();
  const r = run(box, ['--reason', 'Pre Deploy/Urgent']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(dumps(box)[0], /-pre-deploy-urgent\.dump$/);
});

test('a recent event backup makes the next event skip', () => {
  const box = sandbox();
  marker(box, 2);
  const r = run(box, ['--reason', 'orchestrator']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(dumps(box), []);
  assert.match(r.stderr, /skipped, an event backup ran less than 10m ago/);
  assert.doesNotMatch(calls(box), /pg_dump/);
});

test('--force runs through the debounce', () => {
  const box = sandbox();
  marker(box, 2);
  const r = run(box, ['--reason', 'orchestrator', '--force']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(dumps(box).length, 1);
  assert.match(calls(box), /pg_dump/);
});

test('a marker older than ten minutes does not skip', () => {
  const box = sandbox();
  marker(box, 20);
  const r = run(box, ['--reason', 'orchestrator']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(dumps(box).length, 1);
});

test('the scheduled run ignores the debounce', () => {
  const box = sandbox();
  marker(box, 1);
  const r = run(box);
  assert.equal(r.status, 0, r.stderr);
  assert.match(dumps(box)[0], /-scheduled\.dump$/);
  assert.match(calls(box), /pg_dump/);
});

test('an absent container is a silent no-op', () => {
  const box = sandbox();
  const r = run(box, ['--reason', 'orchestrator'], { NO_CONTAINER: '1' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(dumps(box), []);
  assert.match(r.stderr, /container infisical-postgres-1 is absent, skipping/);
  assert.doesNotMatch(calls(box), /pg_dump/);
});

test('retention prunes old event dumps but never the newest one', () => {
  const box = sandbox();
  fs.mkdirSync(box.backups, { recursive: true, mode: 0o700 });
  const old = path.join(box.backups, 'roostr_web-20200101T000000Z-orchestrator.dump');
  const newest = path.join(box.backups, 'roostr_web-20200102T000000Z-orchestrator.dump');
  fs.writeFileSync(old, 'old');
  fs.writeFileSync(newest, 'newest');
  const past = new Date(Date.now() - 30 * 24 * 3600 * 1000);
  fs.utimesSync(old, past, past);
  fs.utimesSync(newest, past, past);

  const r = run(box); // scheduled, so the debounce cannot hide the run
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(old), false, 'the older event dump is pruned');
  assert.equal(fs.existsSync(newest), true, 'the newest event dump survives');
  assert.match(r.stderr, /pruned .*20200101T000000Z-orchestrator\.dump/);
});

test('an encrypted newest event dump is protected from retention too', () => {
  const box = sandbox();
  fs.mkdirSync(box.backups, { recursive: true, mode: 0o700 });
  const old = path.join(box.backups, 'roostr_web-20200101T000000Z-orchestrator.dump');
  const newest = path.join(box.backups, 'roostr_web-20200102T000000Z-orchestrator.dump.age');
  fs.writeFileSync(old, 'old');
  fs.writeFileSync(newest, 'newest');
  const past = new Date(Date.now() - 30 * 24 * 3600 * 1000);
  fs.utimesSync(old, past, past);
  fs.utimesSync(newest, past, past);

  const r = run(box, [], { ROOSTR_WEB_BACKUP_AGE: 'age1examplekey' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(newest), true);
});

function fakeChild(calls) {
  const child = new EventEmitter();
  child.unref = () => { calls.unrefd = (calls.unrefd || 0) + 1; };
  return child;
}

function spawnRecorder(calls) {
  return (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return fakeChild(calls);
  };
}

function executeDeps(calls, overrides = {}) {
  return {
    env: {},
    herdrRunner: async (args) => {
      if (args[0] === 'pane' && args[1] === 'split') {
        return JSON.stringify({ result: { pane_id: 'w1:p42' } });
      }
      return '';
    },
    reportModule: { writeReport: () => {} },
    ledgerModule: { spawn: () => ({ runId: 'r1' }) },
    spawn: spawnRecorder(calls),
    ...overrides,
  };
}

test('an orchestrator spawn calls the backup detached with the orchestrator reason', async () => {
  const calls = [];
  const res = await orchestrator.executeSpawn(
    { task: 'start the crew', role: 'orchestrator', kind: 'claude' },
    executeDeps(calls),
  );
  assert.equal(res.success, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'bash');
  assert.deepEqual(calls[0].args, [backupScript, '--reason', 'orchestrator']);
  assert.equal(calls[0].opts.detached, true);
  assert.equal(calls[0].opts.stdio, 'ignore');
  assert.equal(calls.unrefd, 1);
});

test('a head-honcho spawn triggers the same event backup', async () => {
  const calls = [];
  await orchestrator.executeSpawn(
    { task: 'start the crew', role: 'head-honcho', kind: 'claude' },
    executeDeps(calls),
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, [backupScript, '--reason', 'orchestrator']);
});

test('a worker spawn does not trigger a backup', async () => {
  const calls = [];
  await orchestrator.executeSpawn(
    { task: 'write the tests', role: 'worker', kind: 'claude' },
    executeDeps(calls),
  );
  assert.deepEqual(calls, []);
});

test('a reuse spawn with the orchestrator role also triggers it', async () => {
  const calls = [];
  await orchestrator.executeSpawn(
    { task: 'start the crew', role: 'orchestrator', reuse: 'w1:p9', name: 'lead' },
    executeDeps(calls),
  );
  assert.equal(calls.length, 1);
});

test('a trigger that cannot start only logs, the spawn still succeeds', async () => {
  const calls = [];
  let stderr = '';
  const res = await orchestrator.executeSpawn(
    { task: 'start the crew', role: 'orchestrator', kind: 'claude' },
    executeDeps(calls, {
      spawn: () => { throw new Error('bash vanished'); },
      stderr: { write: (s) => { stderr += s; } },
    }),
  );
  assert.equal(res.success, true);
  assert.match(stderr, /backup trigger failed: bash vanished/);
});

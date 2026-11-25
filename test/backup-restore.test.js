'use strict';
// The backup and restore scripts are shell, so this suite runs them against a
// fake docker/pg_restore/age/scp/curl on PATH and checks the observable
// contract: where the dump lands, its modes, when old dumps are pruned, when a
// broken archive stops the run, the confirmation gate and the restore flags.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const repo = path.join(__dirname, '..');
const backupScript = path.join(repo, 'scripts', 'backup-web.sh');
const restoreScript = path.join(repo, 'scripts', 'restore-web.sh');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-web-backup-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

let seq = 0;
const FAKE_DUMP = 'FAKE CUSTOM ARCHIVE\n';

function writeBin(dir, name, body) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body);
  fs.chmodSync(file, 0o755);
  return file;
}

// One sandbox per test: its own HOME, backup dir, fake bin dir and call log.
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
  *" pg_dump "*)
    [ "\${FAIL_DUMP:-0}" = "1" ] && { echo "dump exploded" >&2; exit 1; }
    printf '${FAKE_DUMP}'
    ;;
  *" pg_restore "*--list*)
    cat >> /dev/null
    [ "\${FAIL_LIST:-0}" = "1" ] && exit 0
    printf '; Archive created at fake\\n;\\n1; 1259 16385 TABLE public contributions owner\\n2; 0 0 TABLE DATA public contributions owner\\n3; 0 0 INDEX public contributions_pkey owner\\n'
    exit 0
    ;;
  *" pg_restore "*)
    cat >> /dev/null
    exit "\${RESTORE_STATUS:-0}"
    ;;
  *" psql "*)
    printf '%s\\n' "\${SCHEMA_VERSION:-5}"
    ;;
esac
exit 0
`);
  writeBin(bin, 'pg_restore', `#!/usr/bin/env bash
printf 'pg_restore %s\\n' "$*" >> ${JSON.stringify(log)}
for arg in "$@"; do last="$arg"; done
[ -f "$last" ] || { echo "no such file" >&2; exit 1; }
[ -s "$last" ] || { echo "damaged archive" >&2; exit 1; }
cat "$last" > /dev/null
[ "\${FAIL_LIST:-0}" = "1" ] && exit 0
printf '; Archive created at fake\\n;\\n1; 1259 16385 TABLE public contributions owner\\n2; 0 0 TABLE DATA public contributions owner\\n3; 0 0 INDEX public contributions_pkey owner\\n'
`);
  writeBin(bin, 'age', `#!/usr/bin/env bash
printf 'age %s\\n' "$*" >> ${JSON.stringify(log)}
out=""
prev=""
decrypt=0
for arg in "$@"; do
  case "$prev" in
    --output) out="$arg" ;;
  esac
  [ "$arg" = "--decrypt" ] && decrypt=1
  prev="$arg"
done
src="\${!#}"
if [ "$decrypt" = "1" ]; then cat "$src" > "$out"; else cat "$src" > "$out"; fi
`);
  writeBin(bin, 'scp', `#!/usr/bin/env bash
printf 'scp %s\\n' "$*" >> ${JSON.stringify(log)}
[ "\${FAIL_SCP:-0}" = "1" ] && { echo "scp refused" >&2; exit 1; }
exit 0
`);
  writeBin(bin, 'curl', `#!/usr/bin/env bash
printf 'curl %s\\n' "$*" >> ${JSON.stringify(log)}
printf '200'
`);

  const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` };
  for (const key of Object.keys(env)) {
    if (key.startsWith('ROOSTR_WEB_')) delete env[key];
  }
  return { dir, home, bin, log, env, backups: path.join(home, '.roostr', 'web-backups') };
}

function run(script, box, args = [], extraEnv = {}, input = undefined) {
  return spawnSync('bash', [script, ...args], {
    cwd: box.dir,
    env: { ...box.env, ...extraEnv },
    encoding: 'utf8',
    timeout: 60 * 1000,
    input,
  });
}

function calls(box) {
  return fs.readFileSync(box.log, 'utf8');
}

function dumps(box) {
  if (!fs.existsSync(box.backups)) return [];
  return fs.readdirSync(box.backups).filter((n) => !n.startsWith('.'));
}

function modes(box, name) {
  return fs.statSync(path.join(box.backups, name)).mode & 0o777;
}

test('backup writes a dated dump, 0600 in a 0700 directory', () => {
  const box = sandbox();
  const r = run(backupScript, box);
  assert.equal(r.status, 0, r.stderr);
  const names = dumps(box);
  assert.equal(names.length, 1);
  assert.match(names[0], /^roostr_web-\d{8}T\d{6}Z-scheduled\.dump$/);
  assert.equal(modes(box, names[0]), 0o600);
  assert.equal(fs.statSync(box.backups).mode & 0o777, 0o700);
  assert.match(calls(box), /docker exec infisical-postgres-1 pg_dump --format=custom/);
  assert.match(calls(box), /pg_restore --list/);
  assert.ok(r.stdout.trim().endsWith(names[0]), r.stdout);
  assert.ok(fs.existsSync(path.join(box.backups, '.last-success')));
});

test('a failed backup calls the operator hook', () => {
  const box = sandbox();
  const hook = path.join(box.dir, 'alert.sh');
  const seen = path.join(box.dir, 'alert.txt');
  fs.writeFileSync(hook, `#!/usr/bin/env bash\nprintf '%s\\n' "$1" > ${JSON.stringify(seen)}\n`);
  fs.chmodSync(hook, 0o755);
  const r = run(backupScript, box, [], { FAIL_DUMP: '1', ROOSTR_WEB_BACKUP_ON_FAILURE: hook });
  assert.notEqual(r.status, 0);
  assert.ok(fs.existsSync(seen), r.stderr + r.stdout);
  assert.equal(fs.readFileSync(seen, 'utf8').trim(), 'backup-failed');
});

test('an age recipient encrypts and removes the plaintext dump', () => {
  const box = sandbox();
  const r = run(backupScript, box, [], { ROOSTR_WEB_BACKUP_AGE: 'age1examplekey' });
  assert.equal(r.status, 0, r.stderr);
  const names = dumps(box);
  assert.equal(names.length, 1);
  assert.match(names[0], /\.dump\.age$/);
  assert.equal(modes(box, names[0]), 0o600);
  assert.match(calls(box), /age --encrypt --recipient age1examplekey/);
  assert.doesNotMatch(r.stderr, /unencrypted/);
});

test('without a recipient the run says it is unencrypted', () => {
  const box = sandbox();
  const r = run(backupScript, box);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /unencrypted/);
});

test('a failed dump exits nonzero and leaves old dumps alone', () => {
  const box = sandbox();
  fs.mkdirSync(box.backups, { recursive: true, mode: 0o700 });
  const old = path.join(box.backups, 'roostr_web-20200101T000000Z.dump');
  fs.writeFileSync(old, 'old');
  const r = run(backupScript, box, [], { FAIL_DUMP: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /previous dumps are untouched/);
  assert.deepEqual(dumps(box), ['roostr_web-20200101T000000Z.dump']);
});

test('an empty listing fails the run, keeps old dumps and prunes nothing', () => {
  const box = sandbox();
  fs.mkdirSync(box.backups, { recursive: true, mode: 0o700 });
  const old = path.join(box.backups, 'roostr_web-20200101T000000Z.dump');
  fs.writeFileSync(old, 'old');
  // 30 days old, so retention would remove it if the run got that far.
  const past = new Date(Date.now() - 30 * 24 * 3600 * 1000);
  fs.utimesSync(old, past, past);

  const r = run(backupScript, box, [], { FAIL_LIST: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /--list returned nothing/);
  assert.deepEqual(dumps(box), ['roostr_web-20200101T000000Z.dump']);
  assert.match(fs.readFileSync(old, 'utf8'), /old/);
});

test('retention deletes only after a verified dump', () => {
  const box = sandbox();
  fs.mkdirSync(box.backups, { recursive: true, mode: 0o700 });
  const old = path.join(box.backups, 'roostr_web-20200101T000000Z.dump');
  fs.writeFileSync(old, 'old');
  const past = new Date(Date.now() - 30 * 24 * 3600 * 1000);
  fs.utimesSync(old, past, past);

  const r = run(backupScript, box);
  assert.equal(r.status, 0, r.stderr);
  const names = dumps(box);
  assert.equal(names.length, 1, names.join(','));
  assert.notEqual(names[0], 'roostr_web-20200101T000000Z.dump');
  assert.ok(!fs.existsSync(old));
  assert.match(r.stderr, /pruned /);
});

test('a dump inside the retention window survives', () => {
  const box = sandbox();
  fs.mkdirSync(box.backups, { recursive: true, mode: 0o700 });
  const recent = path.join(box.backups, 'roostr_web-20200101T000000Z.dump');
  fs.writeFileSync(recent, 'recent');

  const r = run(backupScript, box);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(dumps(box).length, 2);
  assert.ok(fs.existsSync(recent));
});

test('a stale temporary dump from a killed run is cleaned up', () => {
  const box = sandbox();
  fs.mkdirSync(box.backups, { recursive: true, mode: 0o700 });
  const stale = path.join(box.backups, '.roostr_web-20200101T000000Z-abcd.dump');
  fs.writeFileSync(stale, 'partial');
  const past = new Date(Date.now() - 3 * 24 * 3600 * 1000);
  fs.utimesSync(stale, past, past);

  const r = run(backupScript, box);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(stale));
});

test('the remote hook copies the finished dump', () => {
  const box = sandbox();
  const r = run(backupScript, box, [], { ROOSTR_WEB_BACKUP_REMOTE: 'backup@example.test:/srv/dumps' });
  assert.equal(r.status, 0, r.stderr);
  const name = dumps(box)[0];
  assert.match(calls(box), new RegExp(`scp -q .*${name} backup@example\\.test:/srv/dumps/`));
  assert.match(r.stderr, /offsite copy done/);
});

test('a failed offsite copy fails the run loudly', () => {
  const box = sandbox();
  const r = run(backupScript, box, [], {
    ROOSTR_WEB_BACKUP_REMOTE: 'backup@example.test:/srv/dumps',
    FAIL_SCP: '1',
  });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /offsite copy to backup@example\.test:\/srv\/dumps failed/);
});

test('restore refuses a non-interactive shell without --yes', () => {
  const box = sandbox();
  const file = path.join(box.dir, 'x.dump');
  fs.writeFileSync(file, FAKE_DUMP);
  const r = run(restoreScript, box, [file]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /re-run with --yes/);
  assert.doesNotMatch(calls(box), /pg_restore --clean/);
});

test('restore --yes lists first, then restores with the safe flags', () => {
  const box = sandbox();
  const file = path.join(box.dir, 'x.dump');
  fs.writeFileSync(file, FAKE_DUMP);
  const r = run(restoreScript, box, [file, '--yes']);
  assert.equal(r.status, 0, r.stderr);
  const log = calls(box);
  const listed = log.indexOf('pg_restore --list');
  const restored = log.indexOf('pg_restore --clean');
  assert.ok(listed >= 0, log);
  assert.ok(restored > listed, log);
  assert.match(log, /--clean --if-exists --no-owner --username=infisical --dbname=roostr_web/);
  assert.match(r.stdout, /objects: 1 table data, 1 index/);
  assert.match(r.stdout, /schema version: 5/);
  assert.match(r.stdout, /healthz: 200 http/);
});

test('restore of an encrypted dump decrypts before listing', () => {
  const box = sandbox();
  const file = path.join(box.dir, 'x.dump.age');
  fs.writeFileSync(file, FAKE_DUMP);
  const r = run(restoreScript, box, [file, '--yes']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(calls(box), /age --decrypt --output/);
});

test('restore of an empty archive stops before touching the database', () => {
  const box = sandbox();
  const file = path.join(box.dir, 'x.dump');
  fs.writeFileSync(file, FAKE_DUMP);
  const r = run(restoreScript, box, [file, '--yes'], { FAIL_LIST: '1' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /lists nothing/);
  assert.doesNotMatch(calls(box), /pg_restore --clean/);
});

test('restore of a damaged archive fails the list check', () => {
  const box = sandbox();
  const file = path.join(box.dir, 'x.dump');
  fs.writeFileSync(file, '');
  const r = run(restoreScript, box, [file, '--yes']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /archive is damaged/);
});

test('restore reports a pg_restore failure in its exit code', () => {
  const box = sandbox();
  const file = path.join(box.dir, 'x.dump');
  fs.writeFileSync(file, FAKE_DUMP);
  const r = run(restoreScript, box, [file, '--yes'], { RESTORE_STATUS: '1' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /pg_restore reported errors/);
});

test('restore requires a readable file', () => {
  const box = sandbox();
  const r = run(restoreScript, box, [path.join(box.dir, 'missing.dump'), '--yes']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /no such file/);
  const u = run(restoreScript, box, []);
  assert.equal(u.status, 2);
  assert.match(u.stderr, /usage/);
});

test('the units encode the schedule, persistence and the boot delay', () => {
  const unitDir = path.join(repo, 'deploy');
  const service = fs.readFileSync(path.join(unitDir, 'roostr-web-backup.service'), 'utf8');
  const timer = fs.readFileSync(path.join(unitDir, 'roostr-web-backup.timer'), 'utf8');
  assert.match(service, /^Type=oneshot$/m);
  assert.match(service, /^EnvironmentFile=-\/etc\/roostr\/web-backup\.env$/m);
  assert.match(service, /^ExecStart=\/usr\/local\/bin\/backup-web\.sh$/m);
  assert.match(timer, /^OnCalendar=\*-\*-\* 03:20:00$/m);
  assert.match(timer, /^Persistent=true$/m);
  assert.match(timer, /^OnBootSec=15min$/m);
  assert.match(timer, /^WantedBy=timers\.target$/m);
});

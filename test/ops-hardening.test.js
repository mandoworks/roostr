'use strict';
// Ops hardening: scripts/render-web-env.sh, its 0600 output, the refusal path
// and the --force override. secra is stubbed on PATH so no real secret or
// network is involved.
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'render-web-env.sh');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-render-env-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const VALUES = {
  ROOSTR_WEB_HOST: '0.0.0.0',
  ROOSTR_WEB_PORT: '8970',
  ROOSTR_WEB_DB_URL: 'postgres://roostr_web_app:pw@172.31.0.5:5432/roostr_web',
  ROOSTR_WEB_SESSION_SECRET: 'session-secret-value',
  ROOSTR_WEB_RP_ID: 'roostr.mando.works',
  ROOSTR_WEB_PUBLIC_HOST: 'roostr.mando.works',
  BREVO_API_KEY: 'brevo-key-value',
  ROOSTR_OPERATOR_MAILBOX: 'hello@example.test',
};
const REQUIRED = ['ROOSTR_WEB_DB_URL', 'ROOSTR_WEB_SESSION_SECRET', 'ROOSTR_WEB_PUBLIC_HOST', 'BREVO_API_KEY'];

const bin = path.join(tmp, 'bin');
fs.mkdirSync(bin);
const log = path.join(tmp, 'secra.log');
const stub = path.join(bin, 'secra');
fs.writeFileSync(stub, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> ${JSON.stringify(log)}
[ "$1" = "get" ] || exit 1
key="$2"
case "$key" in
${Object.keys(VALUES).map((k) => `  ${k}) printf '%s' ${JSON.stringify(VALUES[k])} ;;`).join('\n')}
  *) exit 1 ;;
esac
`);
fs.chmodSync(stub, 0o755);

let n = 0;
const freshDir = () => {
  const dir = path.join(tmp, `d${++n}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
};

function run(args, home) {
  const res = spawnSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: home },
  });
  return res;
}

function keysIn(file) {
  return fs.readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => line.slice(0, line.indexOf('=')));
}

test('renders the default path at mode 0600 and prints no secret', () => {
  const home = freshDir();
  const target = path.join(home, '.secrets', 'roostr_web.env');
  const res = run([], home);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  assert.deepEqual(keysIn(target), [
    'ROOSTR_WEB_HOST',
    'ROOSTR_WEB_PORT',
    'ROOSTR_WEB_DB_URL',
    'ROOSTR_WEB_SESSION_SECRET',
    'ROOSTR_WEB_RP_ID',
    'ROOSTR_WEB_PUBLIC_HOST',
    'BREVO_API_KEY',
    'ROOSTR_OPERATOR_MAILBOX',
  ]);
  assert.match(fs.readFileSync(target, 'utf8'), /^ROOSTR_WEB_DB_URL=postgres:\/\/roostr_web_app:/m);
  for (const value of Object.values(VALUES)) {
    assert.equal(res.stdout.includes(value), false, `${value} leaked to stdout`);
  }
});

test('queries secra with the roostr project and prod environment', () => {
  fs.writeFileSync(log, '');
  const home = freshDir();
  const target = path.join(home, 'out.env');
  const res = run([target], home);
  assert.equal(res.status, 0, res.stderr);
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.ok(calls.length >= REQUIRED.length);
  for (const call of calls) assert.match(call, /^get \S+ --project roostr --env prod$/);
  for (const key of REQUIRED) assert.ok(calls.some((c) => c.startsWith(`get ${key} `)), `missing ${key}`);
});

test('honours an explicit target path', () => {
  const home = freshDir();
  const target = path.join(home, 'custom.env');
  const res = run([target], home);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
});

test('refuses a newer target without --force', () => {
  const home = freshDir();
  const target = path.join(home, 'out.env');
  fs.writeFileSync(target, 'ROOSTR_WEB_DB_URL=hand-edit\n', { mode: 0o600 });
  const future = new Date(Date.now() + 120_000);
  fs.utimesSync(target, future, future);
  const res = run([target], home);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /--force/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'ROOSTR_WEB_DB_URL=hand-edit\n');
});

test('--force overwrites a newer target', () => {
  const home = freshDir();
  const target = path.join(home, 'out.env');
  fs.writeFileSync(target, 'ROOSTR_WEB_DB_URL=hand-edit\n', { mode: 0o644 });
  const future = new Date(Date.now() + 120_000);
  fs.utimesSync(target, future, future);
  const res = run(['--force', target], home);
  assert.equal(res.status, 0, res.stderr);
  assert.match(fs.readFileSync(target, 'utf8'), /^ROOSTR_WEB_DB_URL=postgres:/m);
  assert.equal(fs.statSync(target).mode & 0o777, 0o600);
});

test('re-renders an ordinary older target without --force', () => {
  const home = freshDir();
  const target = path.join(home, 'out.env');
  assert.equal(run([target], home).status, 0);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(target, old, old);
  const res = run([target], home);
  assert.equal(res.status, 0, res.stderr);
});

test('fails and keeps the old file when a required key is missing', () => {
  const home = freshDir();
  const target = path.join(home, 'out.env');
  const partial = path.join(home, 'partial');
  fs.mkdirSync(partial);
  fs.writeFileSync(path.join(partial, 'secra'), `#!/usr/bin/env bash
[ "$2" = "BREVO_API_KEY" ] && exit 1
case "$2" in
${Object.entries(VALUES).filter(([k]) => k !== 'BREVO_API_KEY').map(([k, v]) => `  ${k}) printf '%s' ${JSON.stringify(v)} ;;`).join('\n')}
  *) exit 1 ;;
esac
`);
  fs.chmodSync(path.join(partial, 'secra'), 0o755);
  fs.writeFileSync(target, 'old\n', { mode: 0o600 });
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(target, old, old);
  const res = spawnSync('bash', [SCRIPT, target], {
    encoding: 'utf8',
    env: { PATH: `${partial}${path.delimiter}${process.env.PATH}`, HOME: home },
  });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /BREVO_API_KEY/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'old\n');
});

test('help exits 0', () => {
  const res = run(['--help'], tmp);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /--force/);
});

test('the firewall file is the exact rule in iptables-save form', () => {
  const rule = path.join(ROOT, 'deploy', 'iptables-roostr.rules');
  const lines = fs.readFileSync(rule, 'utf8').split('\n').filter((l) => l && !l.startsWith('#'));
  assert.deepEqual(lines, [
    '-A INPUT -s 172.18.0.0/16 -d 172.18.0.1/32 -p tcp -m tcp --dport 8970 -j ACCEPT',
  ]);
});

test('the deploy and web docs carry the persistence and reload paths', () => {
  const deploy = fs.readFileSync(path.join(ROOT, 'deploy', 'README.md'), 'utf8');
  assert.match(deploy, /\/etc\/iptables\/rules\.v4/);
  assert.match(deploy, /iptables -C/);
  assert.match(deploy, /netfilter-persistent save/);
  assert.match(deploy, /iptables-restore --test/);
  const web = fs.readFileSync(path.join(ROOT, 'web', 'README.md'), 'utf8');
  assert.match(web, /secra/);
  assert.match(web, /render-web-env\.sh/);
  assert.match(web, /systemd\/user\/roostr-web\.service/);
  assert.match(web, /docker restart caddy/);
  assert.match(web, /iptables -C/);
});

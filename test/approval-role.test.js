'use strict';
// A token decision must carry an authoritative role: either an explicit
// --role, or the role stored on the token label the caller names. The legacy
// `--actor hermita` name alone no longer proves residency on the CLI.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const approvals = require('../src/approvals');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-approval-role-'));
const dir = path.join(root, 'state');
fs.mkdirSync(dir, { recursive: true });

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function writeTokens(entries) {
  fs.writeFileSync(path.join(dir, 'tokens.json'), JSON.stringify({ tokens: entries }));
}

function capture() {
  const buf = { text: '' };
  buf.write = (chunk) => { buf.text += String(chunk); return true; };
  return buf;
}

let seq = 0;
function freshRoutine(overrides = {}) {
  seq += 1;
  return approvals.createApproval({
    agentId: `role-worker-${seq}`,
    action: 'run the test suite',
    riskClass: 'routine',
    host: 'ovh',
  }, { dir });
}

async function decide(args) {
  const out = capture();
  const err = capture();
  const code = await approvals.main(['decide', ...args], { dir, stdout: out, stderr: err });
  return { code, out: out.text, err: err.text };
}

test('name-only hermita still passes assertAuthority when no role is supplied', () => {
  const a = freshRoutine();
  const decided = approvals.decideApproval({
    id: a.id, decision: 'approved', actor: 'hermita', authType: 'token', options: { dir },
  });
  assert.equal(decided.status, 'approved');
  assert.equal(decided.decidedBy, 'hermita');
});

test('an explicit resident-operator role is accepted', async () => {
  const a = freshRoutine();
  const r = await decide([
    a.id, '--decision', 'approved', '--auth', 'token',
    '--actor', 'ops', '--role', 'resident-operator',
  ]);
  assert.equal(r.code, 0, r.err);
  assert.equal(approvals.getApproval(a.id, { dir }).status, 'approved');
});

test('an explicit role wins over the hermita actor name', async () => {
  const a = freshRoutine();
  const r = await decide([
    a.id, '--decision', 'approved', '--auth', 'token',
    '--actor', 'hermita', '--role', 'worker',
  ]);
  assert.equal(r.code, 2);
  assert.match(r.err, /resident-operator/);
  assert.equal(approvals.getApproval(a.id, { dir }).status, 'pending');
});

test('CLI token auth without a role or label is rejected, even for the hermita name', async () => {
  const a = freshRoutine();
  const r = await decide([a.id, '--decision', 'approved', '--auth', 'token', '--actor', 'hermita']);
  assert.equal(r.code, 2);
  assert.match(r.err, /--role resident-operator or --token-label/);
  assert.equal(approvals.getApproval(a.id, { dir }).status, 'pending');
});

test('a resident-operator token label supplies the stored role', async () => {
  writeTokens([{ label: 'ovh-resident', hash: 'x', role: 'resident-operator', hostScope: 'ovh' }]);
  const a = freshRoutine();
  const r = await decide([a.id, '--decision', 'approved', '--auth', 'token', '--token-label', 'ovh-resident']);
  assert.equal(r.code, 0, r.err);
  const decided = approvals.getApproval(a.id, { dir });
  assert.equal(decided.status, 'approved');
  assert.equal(decided.decidedBy, 'ovh-resident');
});

test('a worker token label is rejected with 403 and a readable reason', async () => {
  writeTokens([{ label: 'worker-nine', hash: 'y', role: 'worker', hostScope: null }]);
  const a = freshRoutine();
  const r = await decide([a.id, '--decision', 'approved', '--auth', 'token', '--token-label', 'worker-nine']);
  assert.equal(r.code, 2);
  assert.match(r.err, /403|resident-operator/i);
  assert.match(r.err, /resident-operator/);
  assert.equal(approvals.getApproval(a.id, { dir }).status, 'pending');
});

test('an unknown token label is rejected with 403 and names the label', async () => {
  writeTokens([]);
  const a = freshRoutine();
  const r = await decide([a.id, '--decision', 'approved', '--auth', 'token', '--token-label', 'ghost']);
  assert.equal(r.code, 2);
  assert.match(r.err, /unknown token label: ghost/);
  assert.equal(approvals.getApproval(a.id, { dir }).status, 'pending');
});

test('a token label cannot escalate a non-ovh or big-decision approval', async () => {
  writeTokens([{ label: 'ovh-resident', hash: 'x', role: 'resident-operator', hostScope: 'ovh' }]);
  const mac = approvals.createApproval({
    agentId: 'mac-role', action: 'mac thing', riskClass: 'routine', host: 'mac',
  }, { dir });
  const macRes = await decide([mac.id, '--decision', 'approved', '--auth', 'token', '--token-label', 'ovh-resident']);
  assert.equal(macRes.code, 2);
  assert.match(macRes.err, /host=mac/);

  const big = approvals.createApproval({
    agentId: 'big-role', action: 'publish', riskClass: 'big-decision', host: 'ovh',
  }, { dir });
  const bigRes = await decide([big.id, '--decision', 'approved', '--auth', 'token', '--token-label', 'ovh-resident']);
  assert.equal(bigRes.code, 2);
  assert.match(bigRes.err, /passkey/);
});

test('the default passkey path is unchanged and needs no role or label', async () => {
  const a = freshRoutine();
  const passkey = await approvals.main(
    ['decide', a.id, '--decision', 'approved', '--actor', 'pio'],
    { dir, stdout: capture(), stderr: capture() }
  );
  assert.equal(passkey, 0);
  const decided = approvals.getApproval(a.id, { dir });
  assert.equal(decided.status, 'approved');
  assert.equal(decided.decidedBy, 'pio');

  const mac = approvals.createApproval({
    agentId: 'passkey-mac', action: 'mac thing', riskClass: 'routine', host: 'mac',
  }, { dir });
  const code = await approvals.main(
    ['decide', mac.id, '--decision', 'approved', '--auth', 'passkey'],
    { dir, stdout: capture(), stderr: capture() }
  );
  assert.equal(code, 0);
  assert.equal(approvals.getApproval(mac.id, { dir }).decidedBy, 'operator-passkey');
});

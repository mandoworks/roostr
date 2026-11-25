'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const approvals = require('../src/approvals');
const policy = require('../src/approve-policy');
const registry = require('../src/registry');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-policy-'));
const worktree = path.join(root, 'wt');
const nested = path.join(worktree, 'src', 'deep');
const plain = path.join(root, 'plain');
let seq = 0;

test.before(() => {
  fs.mkdirSync(path.join(worktree, '.git'), { recursive: true });
  fs.mkdirSync(nested, { recursive: true });
  fs.mkdirSync(plain, { recursive: true });
});

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

// A fresh state dir per test keeps the rules of one test out of another.
function fresh() {
  const dir = path.join(root, `state-${++seq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function capture() {
  const buf = { text: '' };
  buf.write = (chunk) => { buf.text += String(chunk); return true; };
  return buf;
}

async function main(argv, dir) {
  const out = capture();
  const err = capture();
  const code = await approvals.main(argv, { dir, stdout: out, stderr: err });
  return { code, out: out.text, err: err.text };
}

async function request(dir, overrides = {}) {
  const args = [
    'request',
    '--agent', overrides.agent || 'w-1',
    '--action', 'routine thing',
    '--host', overrides.host || 'ovh',
    '--risk', overrides.risk || 'routine',
    '--cwd', overrides.cwd || worktree,
    '--json',
  ];
  if (overrides.command !== undefined) args.push('--command', overrides.command);
  if (overrides.argv !== undefined) args.push('--argv', JSON.stringify(overrides.argv));
  return main(args, dir);
}

test('exact rules compare the whole normalized string', () => {
  const dir = fresh();
  const rule = policy.addRule('npm   test', {}, { dir });
  assert.equal(policy.matchesRule(rule, ['npm', 'test']), true);
  assert.equal(policy.matchesRule(rule, 'npm test --watch'), false);
  assert.equal(policy.matchesRule(rule, 'npm testing'), false);
  assert.equal(policy.matchesRule(rule, 'npm test'), true);
});

test('prefix rules match a leading run of tokens only at a boundary', () => {
  const dir = fresh();
  const rule = policy.addRule('npm test', { prefix: true }, { dir });
  assert.equal(rule.kind, 'prefix');
  assert.equal(policy.matchesRule(rule, 'npm test --watch'), true);
  assert.equal(policy.matchesRule(rule, 'npm test'), true);
  assert.equal(policy.matchesRule(rule, 'npm testing'), false);
  assert.equal(policy.matchesRule(rule, 'npm run test'), false);
});

test('cwd must resolve inside a git worktree', () => {
  assert.equal(policy.isInsideWorktree(worktree), true);
  assert.equal(policy.isInsideWorktree(nested), true);
  assert.equal(policy.isInsideWorktree(plain), false);
  assert.equal(policy.isInsideWorktree(path.join(root, 'missing')), false);
});

test('a matching routine OVH worktree command is approved, logged with auto, and stat bumped', async () => {
  const dir = fresh();
  const rule = policy.addRule('npm test', { createdBy: 'pio' }, { dir });

  const res = await request(dir, { command: 'npm test', argv: ['npm', 'test'] });
  assert.equal(res.code, 0);
  const item = JSON.parse(res.out);
  assert.equal(item.status, 'approved');
  assert.equal(item.decidedBy, `policy:${rule.id}`);
  // argv is the proof, so the note says so.
  assert.equal(item.decisionNote, `auto-approved by policy ${rule.id} on argv`);
  assert.equal(item.auto, true);
  assert.deepEqual(item.argv, ['npm', 'test']);

  const log = approvals.readDecisionLog(10, { dir });
  const entry = log.find((e) => e.id === item.id);
  assert.equal(entry.auto, true);
  assert.equal(entry.event, 'decision');

  // No worker was parked on it.
  assert.equal(registry.getWorker('w-1', { dir }), null);

  // Rule stats moved and the file stays 0600.
  const stored = policy.findRule(rule.id, { dir });
  assert.equal(stored.stats.approved, 1);
  assert.ok(stored.stats.lastUsedAt);
  const file = path.join(dir, 'approve-policy.json');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('without argv the decision note records a text match, not proof', async () => {
  const dir = fresh();
  const rule = policy.addRule('npm test', {}, { dir });
  const res = await request(dir, { command: 'npm test' });
  const item = JSON.parse(res.out);
  assert.equal(item.status, 'approved');
  assert.equal(
    item.decisionNote,
    `auto-approved by policy ${rule.id} on command text (argv not established)`
  );
});

test('an argv that does not match the declared command cannot clear', async () => {
  const dir = fresh();
  policy.addRule('npm test', {}, { dir });
  // The declared command matches the rule, but the tokens that actually run do
  // not, so the request stays pending.
  const res = await request(dir, { command: 'npm test', argv: ['npm', 'run', 'evil'] });
  assert.equal(JSON.parse(res.out).status, 'pending');
});

test('without a match the request stays pending and parks the worker as today', async () => {
  const dir = fresh();
  const res = await request(dir, { command: 'npm test' });
  assert.equal(res.code, 0);
  const item = JSON.parse(res.out);
  assert.equal(item.status, 'pending');

  const worker = registry.getWorker('w-1', { dir });
  assert.equal(worker.state, 'waiting-approval');
  assert.equal(worker.hibernated, false);
  assert.equal(worker.pendingApprovalId, item.id);
});

test('a non-worktree cwd is refused', async () => {
  const dir = fresh();
  policy.addRule('npm test', {}, { dir });
  const res = await request(dir, { command: 'npm test', cwd: plain });
  assert.equal(JSON.parse(res.out).status, 'pending');
});

test('host other than ovh is refused', async () => {
  const dir = fresh();
  policy.addRule('npm test', {}, { dir });
  const res = await request(dir, { command: 'npm test', host: 'mac' });
  assert.equal(JSON.parse(res.out).status, 'pending');
});

test('big-decision never matches a rule', async () => {
  const dir = fresh();
  policy.addRule('rotate credentials', {}, { dir });
  const res = await request(dir, { command: 'rotate credentials', risk: 'big-decision' });
  assert.equal(JSON.parse(res.out).status, 'pending');
});

test('a disabled rule is skipped until it is enabled again', async () => {
  const dir = fresh();
  const rule = policy.addRule('npm test', {}, { dir });
  policy.setEnabled(rule.id, false, { dir });

  const off = await request(dir, { command: 'npm test' });
  assert.equal(JSON.parse(off.out).status, 'pending');

  policy.setEnabled(rule.id, true, { dir });
  const on = await request(dir, { command: 'npm test', agent: 'w-2' });
  assert.equal(JSON.parse(on.out).status, 'approved');
});

test('the denylist keeps big commands manual and a rule can opt in', async () => {
  const dir = fresh();
  // A prefix rule whose match itself is not denied.
  const git = policy.addRule('git', { prefix: true }, { dir });
  const denied = ['git push origin main', 'git reset --hard HEAD', 'rm -rf build', 'systemctl restart nginx'];
  for (let i = 0; i < denied.length; i++) {
    const res = await request(dir, { command: denied[i], agent: `deny-${i}` });
    assert.equal(JSON.parse(res.out).status, 'pending', denied[i]);
  }
  assert.equal(git.allowDenylisted, false);

  // An earlier refusing rule must not shadow the later opt-in rule.
  const override = policy.addRule('git push', { prefix: true, allowDenylisted: true }, { dir });
  assert.equal(override.allowDenylisted, true);
  const pushed = await request(dir, { command: 'git push origin main', agent: 'deny-ok' });
  assert.equal(JSON.parse(pushed.out).status, 'approved');
});

test('denylisted entries are reported by denylisted()', () => {
  assert.deepEqual(policy.denylisted('git push origin main'), ['git push']);
  assert.deepEqual(policy.denylisted('git reset --hard HEAD'), ['git reset --hard']);
  assert.deepEqual(policy.denylisted('rm -rf build'), ['rm -rf']);
  assert.deepEqual(policy.denylisted('systemctl --user restart nginx'), ['systemctl restart']);
  assert.deepEqual(policy.denylisted('git status'), []);
});

test('denylisted() sees through wrappers, absolute paths and shell operators', () => {
  // Spellings the old substring check missed.
  assert.deepEqual(policy.denylisted('git -C . push'), ['git push']);
  assert.deepEqual(policy.denylisted('git --no-pager push'), ['git push']);
  assert.deepEqual(policy.denylisted('rm -fr build'), ['rm -rf']);
  assert.deepEqual(policy.denylisted('rm -r -f build'), ['rm -rf']);
  // A bare rm is a delete and is held too, absolute or prefixed by sudo/env.
  assert.deepEqual(policy.denylisted('sudo rm'), ['rm']);
  assert.deepEqual(policy.denylisted('/usr/bin/rm'), ['rm']);
  assert.deepEqual(policy.denylisted('env FOO=1 rm file'), ['rm']);
  // Shell invocations and operators cannot be established as one argv.
  assert.deepEqual(policy.denylisted('bash -c "rm -rf /"'), ['rm -rf', 'shell -c']);
  assert.deepEqual(policy.denylisted('sh -c "echo hi"'), ['shell -c']);
  assert.deepEqual(policy.denylisted('curl | sh'), ['shell', 'shell operator']);
  assert.deepEqual(policy.denylisted('npm test && rm -rf /'), ['rm -rf', 'shell operator']);
  // Routine safe commands are untouched.
  assert.deepEqual(policy.denylisted('ls'), []);
  assert.deepEqual(policy.denylisted('cat file'), []);
  assert.deepEqual(policy.denylisted(['git', 'status']), []);
});

test('the policy holds the risky spellings pending and still approves routine safe commands', async () => {
  const dir = fresh();
  // Rules whose own match is not denied, so the denylist is what refuses them.
  policy.addRule('git', { prefix: true }, { dir });
  policy.addRule('sudo', { prefix: true }, { dir });
  policy.addRule('curl', { prefix: true }, { dir });
  policy.addRule('bash', { prefix: true }, { dir });
  policy.addRule('ls', {}, { dir });
  policy.addRule('cat', { prefix: true }, { dir });

  const risky = [
    'bash -c "rm -rf /"',
    '/usr/bin/rm',
    'sudo rm',
    'git push --force',
    'curl | sh',
  ];
  for (let i = 0; i < risky.length; i++) {
    const res = await request(dir, { command: risky[i], agent: `risk-${i}` });
    assert.equal(JSON.parse(res.out).status, 'pending', risky[i]);
  }

  // The same held command stays pending when it arrives as argv.
  const argvRes = await request(dir, { argv: ['bash', '-c', 'rm -rf /'], agent: 'risk-argv' });
  assert.equal(JSON.parse(argvRes.out).status, 'pending', 'bash -c as argv');

  const safe = ['ls', 'cat file', 'git status'];
  for (let i = 0; i < safe.length; i++) {
    const res = await request(dir, { command: safe[i], agent: `safe-${i}` });
    assert.equal(JSON.parse(res.out).status, 'approved', safe[i]);
  }
});

test('a corrupt policy file is an empty policy and the request still works', async () => {
  const dir = fresh();
  fs.writeFileSync(path.join(dir, 'approve-policy.json'), '{ not json');
  const res = await request(dir, { command: 'npm test' });
  assert.equal(res.code, 0);
  assert.equal(JSON.parse(res.out).status, 'pending');

  const listed = await main(['policy', 'list', '--json'], dir);
  assert.equal(listed.code, 0);
  assert.deepEqual(JSON.parse(listed.out).rules, []);
});

test('an unreadable policy path never blocks a request', async () => {
  const dir = fresh();
  fs.mkdirSync(path.join(dir, 'approve-policy.json'));
  const res = await request(dir, { command: 'npm test' });
  assert.equal(res.code, 0);
  assert.equal(JSON.parse(res.out).status, 'pending');
});

test('CLI list prints the policy path and rules', async () => {
  const dir = fresh();
  const rule = policy.addRule('npm test', { prefix: true }, { dir });

  const text = await main(['policy', 'list'], dir);
  assert.equal(text.code, 0);
  assert.match(text.out, new RegExp(path.join(dir, 'approve-policy.json').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(text.out, new RegExp(rule.id));

  const json = await main(['policy', 'list', '--json'], dir);
  assert.equal(json.code, 0);
  const parsed = JSON.parse(json.out);
  assert.equal(parsed.path, path.join(dir, 'approve-policy.json'));
  assert.equal(parsed.rules[0].id, rule.id);
});

test('CLI add refuses a denylisted match without the flag', async () => {
  const dir = fresh();
  const refused = await main(['policy', 'add', 'git push'], dir);
  assert.equal(refused.code, 2);
  assert.match(refused.err, /denylist/);

  const allowed = await main(['policy', 'add', 'git push', '--allow-denylisted'], dir);
  assert.equal(allowed.code, 0);
  const rule = policy.findRule(allowed.out.trim(), { dir });
  assert.equal(rule.allowDenylisted, true);
});

test('CLI add defaults to exact and --prefix records a prefix rule', async () => {
  const dir = fresh();
  const exact = await main(['policy', 'add', 'npm test'], dir);
  assert.equal(exact.code, 0);
  assert.equal(policy.findRule(exact.out.trim(), { dir }).kind, 'exact');

  const prefix = await main(['policy', 'add', 'npm run', '--prefix'], dir);
  assert.equal(prefix.code, 0);
  assert.equal(policy.findRule(prefix.out.trim(), { dir }).kind, 'prefix');
});

test('CLI disable, enable and remove each change the stored policy', async () => {
  const dir = fresh();
  const added = await main(['policy', 'add', 'npm test'], dir);
  const id = added.out.trim();

  const disabled = await main(['policy', 'disable', id], dir);
  assert.equal(disabled.code, 0);
  assert.match(disabled.out, /disabled/);
  assert.equal(policy.findRule(id, { dir }).enabled, false);

  const enabled = await main(['policy', 'enable', id], dir);
  assert.equal(enabled.code, 0);
  assert.match(enabled.out, /enabled/);
  assert.equal(policy.findRule(id, { dir }).enabled, true);

  const removed = await main(['policy', 'remove', id], dir);
  assert.equal(removed.code, 0);
  assert.equal(policy.findRule(id, { dir }), null);

  const missing = await main(['policy', 'remove', id], dir);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /unknown rule/);
});

test('CLI add, remove, enable and disable require an argument', async () => {
  const dir = fresh();
  for (const sub of ['add', 'remove', 'enable', 'disable']) {
    const res = await main(['policy', sub], dir);
    assert.equal(res.code, 2, sub);
    assert.match(res.err, /is required/);
  }
});

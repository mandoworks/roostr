'use strict';
// src/notify.js: one Pushover-compatible form POST per big decision, secrets
// from argv commands at send time, nothing from the request on the lock screen.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('node:http');
const notify = require('../src/notify');
const approvals = require('../src/approvals');
const config = require('../src/config');

const TOKEN = 'tok-secret-123';
const USER = 'user-secret-456';

// argv that prints a secret, run with execFile: no shell anywhere. The secret
// is joined at run time, so the command itself (stored in config.json) never
// contains it and a scan of the state dir only finds a real leak.
const printer = (value) => {
  const half = Math.floor(value.length / 2);
  return [process.execPath, '-e', `process.stdout.write(${JSON.stringify(value.slice(0, half))} + ${JSON.stringify(`${value.slice(half)}\n`)})`];
};

// A local fake Pushover endpoint. `reply` decides the status (or hangs).
async function fakeServer(reply = () => 200) {
  const hits = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      hits.push({ method: req.method, url: req.url, type: req.headers['content-type'], body, form: Object.fromEntries(new URLSearchParams(body)) });
      const status = reply(hits.length);
      if (status === 'hang') return;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end('{"status":1}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/1/messages.json`;
  return { hits, url, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

function stateDir(notifyConfig) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-notify-'));
  if (notifyConfig) fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ notify: notifyConfig }));
  return dir;
}

const planInput = () => ({
  agentId: 'lead', action: 'Approve plan: Secret Plan Name (2 tasks)', riskClass: 'big-decision',
  command: ['rm', '-rf', '/secret/path'], cwd: '/secret/repo',
  context: {
    kind: 'plan', tasksFile: '/secret/repo/docs/orchestration/tasks.json', planHash: 'a'.repeat(64), plan: 'Secret Plan Name',
    tasks: [{ id: 'leak-id', title: 'Secret Title' }, { id: 'b', title: 'Other' }],
  },
});

test('posts the Pushover fields as a form, with no task text', async () => {
  const srv = await fakeServer();
  try {
    const res = await notify.send(planInput(), {
      url: srv.url, tokenCommand: printer(TOKEN), userCommand: printer(USER), linkUrl: 'https://dash.example/agents/control/#approvals',
    });
    assert.deepEqual(res, { ok: true, status: 200 });
    assert.equal(srv.hits.length, 1);
    const hit = srv.hits[0];
    assert.equal(hit.method, 'POST');
    assert.equal(hit.type, 'application/x-www-form-urlencoded');
    assert.deepEqual(Object.keys(hit.form).sort(), ['message', 'title', 'token', 'url', 'url_title', 'user']);
    assert.equal(hit.form.token, TOKEN);
    assert.equal(hit.form.user, USER);
    assert.equal(hit.form.url, 'https://dash.example/agents/control/#approvals');
    assert.match(hit.form.message, /plan with 2 tasks/);
    for (const leak of ['Secret', 'leak-id', '/secret', 'rm -rf', 'tasks.json']) {
      assert.ok(!hit.form.title.includes(leak) && !hit.form.message.includes(leak), leak);
    }
  } finally {
    await srv.close();
  }
});

test('creating a big decision sends once; a 200 is never retried', async () => {
  const srv = await fakeServer();
  try {
    const dir = stateDir({ url: srv.url, tokenCommand: printer(TOKEN), userCommand: printer(USER) });
    const item = approvals.createApproval(planInput(), { dir });
    const sent = await approvals.notificationFor(item.id);
    assert.equal(sent.ok, true);
    assert.equal(srv.hits.length, 1);
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(srv.hits.length, 1);
    // A routine approval sends nothing.
    const routine = approvals.createApproval({ agentId: 'w', action: 'npm test' }, { dir });
    assert.equal(approvals.notificationFor(routine.id), null);
    assert.equal(srv.hits.length, 1);
  } finally {
    await srv.close();
  }
});

test('a failed or slow send leaves the approval pending and leaks no secret', async () => {
  const fail = await fakeServer(() => 500);
  const slow = await fakeServer(() => 'hang');
  try {
    for (const [srv, deps] of [[fail, {}], [slow, { timeoutMs: 200 }]]) {
      const dir = stateDir({ url: srv.url, tokenCommand: printer(TOKEN), userCommand: printer(USER) });
      const started = Date.now();
      const item = approvals.createApproval(planInput(), { dir, notifyDeps: deps });
      const sent = await approvals.notificationFor(item.id);
      assert.equal(sent.ok, false);
      assert.ok(Date.now() - started < 3000);
      assert.equal(srv.hits.length, 1, 'one attempt, no retry');
      assert.equal(approvals.getApproval(item.id, { dir }).status, 'pending');
      assert.ok(!JSON.stringify(sent).includes(TOKEN) && !JSON.stringify(sent).includes(USER));
      const onDisk = fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
      assert.ok(!onDisk.includes(TOKEN) && !onDisk.includes(USER), 'no secret written to the state dir');
    }
    // Unreachable host and a failing secret command.
    const gone = await notify.send(planInput(), { url: 'http://127.0.0.1:9/x', tokenCommand: printer(TOKEN), userCommand: printer(USER) });
    assert.equal(gone.ok, false);
    const badCmd = await notify.send(planInput(), {
      url: fail.url, tokenCommand: [process.execPath, '-e', `process.stdout.write(${JSON.stringify(TOKEN)}); process.exit(3)`], userCommand: printer(USER),
    });
    assert.deepEqual(badCmd, { ok: false, error: 'token command failed' });
    assert.equal(fail.hits.length, 1, 'no post without both secrets');
  } finally {
    await fail.close();
    await slow.close();
  }
});

test('unset or partial config sends nothing', async () => {
  const srv = await fakeServer();
  try {
    for (const cfg of [null, {}, { url: srv.url }, { url: srv.url, tokenCommand: printer(TOKEN) }, { url: 'ftp://x', tokenCommand: printer(TOKEN), userCommand: printer(USER) }]) {
      assert.deepEqual(await notify.send(planInput(), cfg), { ok: false, skipped: true });
    }
    const dir = stateDir(null);
    const item = approvals.createApproval(planInput(), { dir });
    assert.equal(approvals.notificationFor(item.id), null);
    assert.equal(srv.hits.length, 0);
    assert.equal(config.defaultConfig().notify.url, '', 'no default host');
  } finally {
    await srv.close();
  }
});

test('config accepts argv commands only and http(s) URLs', () => {
  const ok = config.normalize({ notify: { url: 'https://push.example/1/messages.json', tokenCommand: ['secrets', 'get', 'tok'], userCommand: ['secrets', 'get', 'user'], linkUrl: 'https://dash.example/' } });
  assert.deepEqual(ok.warnings, []);
  assert.deepEqual(ok.config.notify.tokenCommand, ['secrets', 'get', 'tok']);
  const bad = config.normalize({ notify: { url: 'javascript:alert(1)', tokenCommand: 'secrets get tok | sh', userCommand: [1] } });
  assert.equal(bad.config.notify.url, '');
  assert.deepEqual(bad.config.notify.tokenCommand, []);
  assert.deepEqual(bad.config.notify.userCommand, []);
  assert.equal(bad.warnings.length, 3);
});

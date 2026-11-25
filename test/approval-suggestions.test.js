'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const suggestions = require('../src/approval-suggestions');
const policy = require('../src/approve-policy');
const board = require('../src/board');
const ui = require('../src/ui');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-suggestions-'));
const worktree = path.join(root, 'wt');
const plain = path.join(root, 'plain');
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();
let seq = 0;

test.before(() => {
  fs.mkdirSync(path.join(worktree, '.git'), { recursive: true });
  fs.mkdirSync(plain, { recursive: true });
});

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

function fresh() {
  const dir = path.join(root, `state-${++seq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function entry(match, status, at, overrides = {}) {
  return {
    event: 'decision',
    riskClass: 'routine',
    host: 'ovh',
    cwd: worktree,
    status,
    command: Array.isArray(match) ? match : [match],
    decidedAt: new Date(at).toISOString(),
    ...overrides,
  };
}

function log(dir, entries) {
  fs.writeFileSync(path.join(dir, 'decisions.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
}

function approveNTimes(match, n, at = NOW - DAY, overrides = {}) {
  return Array.from({ length: n }, () => entry(match, 'approved', at, overrides));
}

test('two approvals stay below the threshold', () => {
  const dir = fresh();
  log(dir, approveNTimes('npm test', 2));
  assert.deepEqual(suggestions.list({ dir, now: NOW }), []);
});

test('three approvals become a suggestion with rising confidence', () => {
  const dir = fresh();
  log(dir, approveNTimes('npm test', 3));
  const list = suggestions.list({ dir, now: NOW });
  assert.equal(list.length, 1);
  assert.equal(list[0].match, 'npm test');
  assert.equal(list[0].approvals, 3);
  assert.equal(list[0].denials, 0);
  assert.ok(list[0].confidence > 0 && list[0].confidence <= 1);
  assert.match(list[0].lastDecidedAt, /^\d{4}-/);

  const more = fresh();
  log(more, approveNTimes('npm test', 8));
  assert.ok(suggestions.list({ dir: more, now: NOW })[0].confidence > list[0].confidence);
});

test('a denial in the last 30 days blocks the suggestion', () => {
  const dir = fresh();
  log(dir, [...approveNTimes('npm test', 5), entry('npm test', 'denied', NOW - 5 * DAY)]);
  assert.deepEqual(suggestions.list({ dir, now: NOW }), []);
});

test('an old denial is allowed only when the 3:1 ratio still holds', () => {
  const dir = fresh();
  log(dir, [
    ...approveNTimes('npm test', 3),
    entry('npm test', 'denied', NOW - 40 * DAY),
    entry('npm test', 'denied', NOW - 50 * DAY),
  ]);
  assert.deepEqual(suggestions.list({ dir, now: NOW }), [], '3 approvals vs 2 denials fails 3:1');

  const ok = fresh();
  log(ok, [...approveNTimes('jest', 4), entry('jest', 'denied', NOW - 40 * DAY)]);
  assert.equal(suggestions.list({ dir: ok, now: NOW }).length, 1, '4:1 passes');
});

test('non-routine, non-ovh and non-worktree decisions are ignored', () => {
  const dir = fresh();
  log(dir, [
    ...approveNTimes('npm test', 3, NOW, { riskClass: 'big-decision' }),
    ...approveNTimes('make build', 3, NOW, { host: 'mac' }),
    ...approveNTimes('cargo test', 3, NOW, { cwd: plain }),
  ]);
  assert.deepEqual(suggestions.list({ dir, now: NOW }), []);
});

test('a command already covered by an enabled rule is excluded', () => {
  const dir = fresh();
  log(dir, [...approveNTimes('npm test', 3), ...approveNTimes('git status', 3)]);
  policy.addRule('npm', { prefix: true }, { dir });
  policy.addRule('git status', {}, { dir });
  assert.deepEqual(suggestions.list({ dir, now: NOW }), []);

  // A disabled rule covers nothing.
  const rule = policy.loadPolicy({ dir }).rules.find((r) => r.match === 'git status');
  policy.setEnabled(rule.id, false, { dir });
  assert.deepEqual(suggestions.list({ dir, now: NOW }).map((s) => s.match), ['git status']);
});

test('a denylisted command needs every decision approved and accept opts in', () => {
  const dir = fresh();
  log(dir, [...approveNTimes('git push origin main', 3), entry('git push origin main', 'denied', NOW - 40 * DAY)]);
  assert.deepEqual(suggestions.list({ dir, now: NOW }), [], 'a denial blocks a denylisted command');

  const ok = fresh();
  log(ok, approveNTimes('git push origin main', 3));
  const found = suggestions.list({ dir: ok, now: NOW });
  assert.equal(found.length, 1);
  assert.equal(found[0].denylisted, true);
  const rule = suggestions.accept('git push origin main', { dir: ok, now: NOW });
  assert.equal(rule.kind, 'exact');
  assert.equal(rule.allowDenylisted, true);
  assert.equal(policy.matchesRule(rule, 'git push origin main'), true);
});

test('accept writes an exact rule and never a prefix rule', () => {
  const dir = fresh();
  log(dir, approveNTimes('npm test', 3));
  const rule = suggestions.accept('npm test', { dir, now: NOW, actor: 'operator' });
  assert.equal(rule.match, 'npm test');
  assert.equal(rule.kind, 'exact');
  assert.equal(rule.createdBy, 'operator');
  assert.equal(policy.matchesRule(rule, 'npm test --watch'), false);
  assert.equal(policy.loadPolicy({ dir }).rules.length, 1);
});

test('accept also works for an arbitrary non-suggested match', () => {
  const dir = fresh();
  log(dir, approveNTimes('npm test', 3));
  const rule = suggestions.accept('pytest -q', { dir, now: NOW });
  assert.equal(rule.match, 'pytest -q');
  assert.equal(rule.kind, 'exact');
});

test('the ignored list hides a match until it is cleared', () => {
  const dir = fresh();
  log(dir, approveNTimes('npm test', 3));
  assert.equal(suggestions.ignoreMatch('npm test', { dir }), 'npm test');
  const file = path.join(dir, suggestions.IGNORED_FILE);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), ['npm test']);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(suggestions.list({ dir, now: NOW }), []);

  suggestions.clearIgnored('npm test', { dir });
  assert.equal(suggestions.list({ dir, now: NOW }).length, 1);
});

test('accept clears an ignored match', () => {
  const dir = fresh();
  log(dir, approveNTimes('npm test', 3));
  suggestions.ignoreMatch('npm test', { dir });
  suggestions.accept('npm test', { dir, now: NOW });
  assert.deepEqual(suggestions.loadIgnored({ dir }), []);
});

test('a missing or corrupt decision log is an empty list, never a throw', () => {
  const dir = fresh();
  assert.deepEqual(suggestions.list({ dir, now: NOW }), []);
  fs.writeFileSync(path.join(dir, 'decisions.jsonl'), '{ torn\nnot json\n');
  assert.deepEqual(suggestions.list({ dir, now: NOW }), []);
  fs.writeFileSync(path.join(dir, suggestions.IGNORED_FILE), '{ nope');
  assert.deepEqual(suggestions.loadIgnored({ dir }), []);
});

test('the TUI renders a suggested allows section and acts on its selection', () => {
  const dir = fresh();
  log(dir, approveNTimes('npm test', 4));
  const file = path.join(dir, 'approvals.json');
  fs.writeFileSync(file, JSON.stringify({ schema: 1, approvals: [] }));
  const saved = process.env.ROOSTR_APPROVALS_FILE;
  process.env.ROOSTR_APPROVALS_FILE = file;
  ui.setColor(false);
  try {
    const st = board.approvalState([], { file });
    st.sel = st.items.length;
    const out = board.approvalLines(st, 100, NOW);
    const text = out.lines.join('\n');
    assert.match(text, /Suggested allows/);
    assert.match(text, /npm test/);
    assert.match(text, /4 approvals/);
    assert.ok(out.hits.some((h) => h.action === 'suggestion-row'));

    const hits = [];
    const model = board.buildModel({
      snap: { panes: [], tabs: [], workspaces: [], agents: [] },
      agents: [],
      mem: { tags: {}, status: {} },
      now: NOW,
    });
    board.render(model, { width: 100, approvals: st, hits });
    assert.ok(hits.some((h) => h.action === 'suggestion-row'));

    const accepted = board.approvalSuggestionAction(st, 'accept', 'npm test');
    assert.equal(accepted.ok, true);
    assert.equal(policy.loadPolicy({ dir }).rules[0].match, 'npm test');
  } finally {
    if (saved === undefined) delete process.env.ROOSTR_APPROVALS_FILE;
    else process.env.ROOSTR_APPROVALS_FILE = saved;
  }
});

// --- HTTP routes --------------------------------------------------------

function makeReq({ method = 'GET', url = '/agents/', headers = {}, body = '' }) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = {};
  for (const [k, v] of Object.entries(headers)) req.headers[k.toLowerCase()] = v;
  req.socket = { remoteAddress: '127.0.0.1' };
  req.destroy = () => {};
  process.nextTick(() => {
    if (body) req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
    req.emit('end');
  });
  return req;
}

function invoke(handler, opts) {
  return new Promise((resolve, reject) => {
    const req = makeReq(opts);
    const headers = {};
    const chunks = [];
    const res = new EventEmitter();
    res.statusCode = 200;
    res.headersSent = false;
    res.setHeader = (name, value) => { headers[name.toLowerCase()] = value; };
    res.getHeader = (name) => headers[name.toLowerCase()];
    res.write = (chunk) => { chunks.push(Buffer.from(String(chunk))); return true; };
    res.end = (chunk) => {
      if (chunk !== undefined) chunks.push(Buffer.from(String(chunk)));
      res.emit('finish');
      resolve({ status: res.statusCode, headers, body: Buffer.concat(chunks).toString('utf8') });
    };
    res.destroy = () => resolve({ status: res.statusCode, headers, body: Buffer.concat(chunks).toString('utf8') });
    try { handler(req, res); } catch (err) { reject(err); }
  });
}

function harness() {
  const { loadConfig } = require('../dashboard/src/config');
  const { createSecretStore } = require('../dashboard/src/secrets');
  const { createAuthService } = require('../dashboard/src/auth');
  const { createHerdrClient } = require('../dashboard/src/herdr');
  const { createRateLimiter } = require('../dashboard/src/ratelimit');
  const { createAuditLogger } = require('../dashboard/src/audit');
  const { createApp } = require('../dashboard/src/app');
  const { signSession } = require('../dashboard/src/session');

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-suggest-api-'));
  const stateDir = path.join(base, 'state');
  const staticDir = path.join(base, 'static');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(staticDir, { recursive: true });
  fs.writeFileSync(path.join(staticDir, 'index.html'), 'x');

  const config = loadConfig({
    PORT: '8971',
    RP_ID: 'example.ts.net',
    ORIGIN: 'https://example.ts.net',
    STATIC_DIR: staticDir,
    ROOSTR_STATE_DIR: stateDir,
    ROOSTR_REPO_DIR: path.join(base, 'repo'),
    AGENT_STATUS_PATH: path.join(base, 'status.json'),
    ROOSTR_DASHBOARD_CONFIG_DIR: path.join(base, 'config'),
    PIORELAY_BASE: '',
  });
  const store = createSecretStore(config.configDir);
  const auth = createAuthService({ config, store, webauthn: {} });
  const herdr = createHerdrClient({
    herdrBin: config.herdrBin,
    timeoutMs: 1000,
    cacheTtlMs: 1,
    execFile: (bin, args, opts, cb) => cb(null, JSON.stringify({ result: { snapshot: { panes: [], agents: [], workspaces: [], tabs: [] } } }), ''),
  });
  const handler = createApp({
    config, store, auth, herdr,
    rateLimiter: createRateLimiter({ maxRequests: 200, windowMs: 10000 }),
    audit: createAuditLogger(store.auditPath),
  });
  const cookie = `roostr_session=${signSession({ sub: 'pio', credId: 'c1' }, store.getSessionSecret(), { ttlMs: 60000 })}`;
  fs.mkdirSync(config.configDir, { recursive: true });
  fs.writeFileSync(store.credentialsPath, JSON.stringify({ credentials: [{ id: 'c1', label: 'Passkey', counter: 0 }] }));
  return { base, stateDir, config, handler, cookie, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

test('the suggestions API requires a session and round-trips accept and ignore', async () => {
  const h = harness();
  try {
    log(h.stateDir, approveNTimes('npm test', 3));

    const unauth = await invoke(h.handler, { url: '/agents/api/approvals/suggestions' });
    assert.equal(unauth.status, 401);

    const list = await invoke(h.handler, { url: '/agents/api/approvals/suggestions', headers: { cookie: h.cookie } });
    assert.equal(list.status, 200);
    assert.deepEqual(JSON.parse(list.body).suggestions.map((s) => s.match), ['npm test']);

    const noCsrf = await invoke(h.handler, {
      method: 'POST',
      url: '/agents/api/approvals/suggestions/accept',
      headers: { cookie: h.cookie },
      body: { match: 'npm test' },
    });
    assert.equal(noCsrf.status, 403);

    const accept = await invoke(h.handler, {
      method: 'POST',
      url: '/agents/api/approvals/suggestions/accept',
      headers: { cookie: h.cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
      body: { match: 'npm test' },
    });
    assert.equal(accept.status, 200);
    assert.equal(JSON.parse(accept.body).rule.match, 'npm test');
    assert.equal(policy.loadPolicy({ dir: h.stateDir }).rules[0].kind, 'exact');

    log(h.stateDir, approveNTimes('git status', 3));
    const ignore = await invoke(h.handler, {
      method: 'POST',
      url: '/agents/api/approvals/suggestions/ignore',
      headers: { cookie: h.cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
      body: { match: 'git status' },
    });
    assert.equal(ignore.status, 200);
    assert.deepEqual(suggestions.loadIgnored({ dir: h.stateDir }), ['git status']);

    const after = await invoke(h.handler, { url: '/agents/api/approvals/suggestions', headers: { cookie: h.cookie } });
    assert.deepEqual(JSON.parse(after.body).suggestions, []);
  } finally {
    h.cleanup();
  }
});

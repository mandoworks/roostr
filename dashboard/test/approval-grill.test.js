'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const approvals = require('../../src/approvals');
const { createApprovalsBridge, buildGrillRequest } = require('../src/approvals-bridge');
const { createApp } = require('../src/app');
const { signSession, formatSessionCookie } = require('../src/session');

const ORIGIN = 'https://dash.example';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-grill-'));
}

function createApproval(dir, overrides = {}) {
  return approvals.createApproval({
    agentId: 'worker-1',
    owner: 'orchestrator',
    host: 'ovh',
    action: 'deploy the release',
    riskClass: 'big-decision',
    command: ['npm', 'run', 'deploy'],
    cwd: '/work/app',
    context: { summary: 'Rollout window closes at 18:00.', prompt: 'SECRET PROMPT BODY', diff: 'SECRET DIFF BODY' },
    ...overrides,
  }, { dir });
}

function createBridge(dir, deps = {}) {
  return createApprovalsBridge({
    roostrStateDir: dir,
    grilldUrl: 'http://127.0.0.1:7433',
    publicOrigin: ORIGIN,
    grillToken: 'grill-token-abc',
    ...deps,
  });
}

function sign(secret, body) {
  return `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
}

// A local GrillRequest-shaped validator matching grilld/models.py.
function assertGrillRequestShape(payload) {
  assert.equal(typeof payload.title, 'string');
  assert.ok(payload.title.length >= 1 && payload.title.length <= 140, 'title max 140');
  assert.match(payload.title, /^Approval: /);
  assert.equal(payload.namespace, 'roostr/approvals');
  assert.equal(payload.branch, 'main');
  assert.equal(payload.agent_harness, 'roostr');
  assert.equal(typeof payload.goal_summary, 'string');
  assert.ok(payload.goal_summary.length >= 1);
  assert.ok(payload.goal_summary.includes('deploy the release'));
  assert.ok(payload.goal_summary.includes('npm run deploy'));
  assert.ok(payload.goal_summary.includes('/work/app'));
  assert.ok(payload.goal_summary.includes('Rollout window closes'));

  assert.ok(Array.isArray(payload.hard_constraints) && payload.hard_constraints.length >= 1);
  for (const c of payload.hard_constraints) {
    assert.ok(c.constraint_id && c.rule);
    assert.ok(['must', 'must_not'].includes(c.enforcement));
    assert.equal(typeof c.source_ref, 'string');
  }
  assert.ok(payload.hard_constraints.some((c) => /exactly as shown/.test(c.rule)));
  assert.ok(payload.hard_constraints.some((c) => /outside the approval cwd/.test(c.rule)));

  assert.ok(Array.isArray(payload.decision_list) && payload.decision_list.length === 1);
  const seed = payload.decision_list[0];
  assert.equal(seed.decision_id, 'approve');
  assert.equal(seed.topic, 'Approve or deny');
  assert.ok(seed.why_it_matters.includes('deploy the release'));
  assert.deepEqual(seed.candidate_options, ['approve', 'deny with changes']);
  assert.equal(seed.recommended_option, 'approve');

  assert.equal(typeof payload.context_pack, 'string');
  assert.ok(payload.context_pack.length > 0);
  assert.ok(!payload.context_pack.includes('SECRET PROMPT BODY'));
  assert.ok(!payload.context_pack.includes('SECRET DIFF BODY'));

  assert.match(payload.callback_url, /\/agents\/api\/approvals\/[^/]+\/grill-callback$/);
  assert.match(payload.callback_secret, /^[0-9a-f]{64}$/);
  assert.equal(payload.callback_meta.roostr_approval_id !== undefined, true);
}

describe('approvals to Chicken-Grill contract', () => {
  it('maps an approval to a valid GrillRequest with bearer auth and a signed callback', async () => {
    const dir = makeTempDir();
    try {
      const approval = createApproval(dir);
      const calls = [];
      const bridge = createBridge(dir, {
        fetchImpl: async (url, opts) => {
          calls.push({ url, opts, body: JSON.parse(opts.body) });
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ session_id: 'grl_1', status: 'agent_thinking' }),
          };
        },
      });

      const out = await bridge.grill(approval.id, { actor: 'pio' });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, 'http://127.0.0.1:7433/api/v1/sessions');
      assert.equal(calls[0].opts.headers.Authorization, 'Bearer grill-token-abc');
      assert.equal(calls[0].opts.headers['Content-Type'], 'application/json');
      assertGrillRequestShape(calls[0].body);
      assert.equal(calls[0].body.request_id, `roostr:${approval.id}`);
      assert.equal(
        calls[0].body.callback_url,
        `${ORIGIN}/agents/api/approvals/${approval.id}/grill-callback`
      );

      assert.equal(out.grillSessionId, 'grl_1');
      assert.equal(out.grillUrl, 'http://127.0.0.1:7433/?session=grl_1');
      assert.equal(out.coopBoardUrl, out.grillUrl);
      const stored = bridge.get(approval.id);
      assert.equal(stored.grillSessionId, 'grl_1');
      assert.equal(stored.grillCallbackSecret, calls[0].body.callback_secret);

      // The token itself never leaks into the URL.
      assert.ok(!calls[0].url.includes('grill-token-abc'));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns a clean 502 when the token file is missing, without calling grilld', async () => {
    const dir = makeTempDir();
    try {
      const approval = createApproval(dir);
      let called = false;
      const bridge = createBridge(dir, {
        grillToken: '',
        grillTokenFile: path.join(dir, 'no-token'),
        fetchImpl: async () => { called = true; return { ok: true, status: 200, text: async () => '{}' }; },
      });
      await assert.rejects(
        () => bridge.grill(approval.id),
        (err) => err.statusCode === 502 && /grill token is not configured/.test(err.message)
      );
      assert.equal(called, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('surfaces upstream 401 and 422 as readable 502 errors', async () => {
    const dir = makeTempDir();
    try {
      const approval = createApproval(dir);
      const unauthorized = createBridge(dir, {
        fetchImpl: async () => ({
          ok: false,
          status: 401,
          text: async () => JSON.stringify({ detail: 'Missing Bearer token' }),
        }),
      });
      await assert.rejects(
        () => unauthorized.grill(approval.id),
        (err) => err.statusCode === 502 && /HTTP 401/.test(err.message) && /Missing Bearer token/.test(err.message)
      );

      const invalid = createBridge(dir, {
        fetchImpl: async () => ({
          ok: false,
          status: 422,
          text: async () => JSON.stringify({ detail: [{ loc: ['body', 'title'], msg: 'field required' }] }),
        }),
      });
      await assert.rejects(
        () => invalid.grill(approval.id),
        (err) => err.statusCode === 502 && /HTTP 422/.test(err.message) && /title/.test(err.message)
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('treats an empty 204 and a network failure as 502', async () => {
    const dir = makeTempDir();
    try {
      const approval = createApproval(dir);
      const empty = createBridge(dir, {
        fetchImpl: async () => ({ ok: true, status: 204, text: async () => '' }),
      });
      await assert.rejects(() => empty.grill(approval.id), (err) => err.statusCode === 502 && /HTTP 204/.test(err.message));

      const offline = createBridge(dir, {
        fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); },
      });
      await assert.rejects(() => offline.grill(approval.id), (err) => err.statusCode === 502 && /ECONNREFUSED/.test(err.message));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('accepts a signed callback, stores the spec, and keeps the first session id', async () => {
    const dir = makeTempDir();
    try {
      const approval = createApproval(dir);
      const bridge = createBridge(dir, {
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ session_id: 'grl_first', status: 'agent_thinking' }),
        }),
      });
      await bridge.grill(approval.id);
      const secret = bridge.get(approval.id).grillCallbackSecret;

      const body = Buffer.from(JSON.stringify({
        session_id: 'grl_first',
        status: 'cooked',
        spec_path: '/specs/cooked.md',
      }), 'utf8');
      const accepted = bridge.grillCallback(approval.id, {
        rawBody: body,
        signature: sign(secret, body),
        payload: JSON.parse(body.toString('utf8')),
      });
      assert.equal(accepted.approval.grillStatus, 'cooked');
      assert.equal(accepted.approval.grillSpecPath, '/specs/cooked.md');
      assert.equal(accepted.approval.grillSessionId, 'grl_first');
      // Never decided by the callback.
      assert.equal(accepted.approval.status, 'pending');

      // A repeat callback from a different session keeps the original id.
      const repeat = Buffer.from(JSON.stringify({
        session_id: 'grl_other',
        status: 'fully_cooked',
        spec_path: '/specs/v2.md',
      }), 'utf8');
      const again = bridge.grillCallback(approval.id, {
        rawBody: repeat,
        signature: sign(secret, repeat),
        payload: JSON.parse(repeat.toString('utf8')),
      });
      assert.equal(again.approval.grillSessionId, 'grl_first');
      assert.equal(again.approval.grillSpecPath, '/specs/v2.md');
      assert.equal(again.approval.status, 'pending');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects a bad signature with 401 and an unknown approval with 404', async () => {
    const dir = makeTempDir();
    try {
      const approval = createApproval(dir);
      const bridge = createBridge(dir, {
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ session_id: 'grl_1', status: 'agent_thinking' }),
        }),
      });
      await bridge.grill(approval.id);
      const body = Buffer.from(JSON.stringify({ session_id: 'grl_1', status: 'cooked' }), 'utf8');

      assert.throws(
        () => bridge.grillCallback(approval.id, {
          rawBody: body,
          signature: sign('wrong-secret', body),
          payload: {},
        }),
        (err) => err.statusCode === 401
      );
      assert.throws(
        () => bridge.grillCallback(approval.id, { rawBody: body, payload: {} }),
        (err) => err.statusCode === 401
      );

      const signed = sign(bridge.get(approval.id).grillCallbackSecret, body);
      assert.throws(
        () => bridge.grillCallback('apr_missing', { rawBody: body, signature: signed, payload: {} }),
        (err) => err.statusCode === 404
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('buildGrillRequest truncates a long title', () => {
    const longAction = 'x'.repeat(400);
    const payload = buildGrillRequest({ ...createApproval(makeTempDir()), action: longAction }, {
      callbackUrl: `${ORIGIN}/cb`,
      callbackSecret: 'a'.repeat(64),
    });
    assert.equal(payload.title.length, 140);
    assert.match(payload.title, /^Approval: /);
  });
});

// --- HTTP route coverage ----------------------------------------------------

function makeReq({ method = 'GET', url = '/agents/', headers = {}, body = '' }) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = {};
  for (const [k, v] of Object.entries(headers)) req.headers[k.toLowerCase()] = v;
  req.socket = { remoteAddress: '127.0.0.1' };
  req.destroy = () => {};
  process.nextTick(() => {
    if (body) req.emit('data', Buffer.from(body));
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
    res.setHeader = (name, value) => { headers[name.toLowerCase()] = value; };
    res.end = (chunk) => {
      if (chunk !== undefined) chunks.push(Buffer.from(String(chunk)));
      resolve({ status: res.statusCode, headers, body: Buffer.concat(chunks).toString('utf8') });
    };
    res.destroy = () => resolve({ status: res.statusCode, headers, body: Buffer.concat(chunks).toString('utf8') });
    try { handler(req, res); } catch (err) { reject(err); }
  });
}

function makeApp(dir) {
  const secret = 'session-secret';
  const config = {
    origin: ORIGIN,
    cookieName: 'roostr_session',
    sessionTtlMs: 60 * 60 * 1000,
    roostrStateDir: dir,
    roostrRepoDir: dir,
    staticDir: dir,
    publicDir: dir,
    piorelayBase: '',
  };
  const handler = createApp({
    config,
    store: { getSessionSecret: () => secret },
    auth: { hasCredentials: () => true },
    herdr: {},
    rateLimiter: { check: () => ({ allowed: true }) },
    audit: { log: () => {} },
    names: { snapshot: () => ({}) },
    approvalsDeps: { grillToken: 'grill-token-abc' },
  });
  const cookie = formatSessionCookie(
    signSession({ sub: 'pio', label: 'Passkey' }, secret, { ttlMs: config.sessionTtlMs }),
    3600,
    config.cookieName
  ).split(';')[0];
  return { handler, cookie };
}

describe('grill HTTP routes', () => {
  it('forwards grillSpecPath from the decide body', async () => {
    const dir = makeTempDir();
    try {
      const { handler, cookie } = makeApp(dir);
      const approval = createApproval(dir);
      const res = await invoke(handler, {
        method: 'POST',
        url: `/agents/api/approvals/${approval.id}/decide`,
        headers: { cookie, 'x-roostr-csrf': '1', origin: ORIGIN },
        body: JSON.stringify({ decision: 'approved', grillSpecPath: '/specs/from-decide.md' }),
      });
      assert.equal(res.status, 200);
      assert.equal(JSON.parse(res.body).approval.grillSpecPath, '/specs/from-decide.md');
      assert.equal(approvals.getApproval(approval.id, { dir }).grillSpecPath, '/specs/from-decide.md');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('accepts the callback route by HMAC and rejects bad signatures and unknown ids', async () => {
    const dir = makeTempDir();
    try {
      const { handler } = makeApp(dir);
      const approval = createApproval(dir);
      const secret = crypto.randomBytes(32).toString('hex');
      approvals.updateApproval(approval.id, { grillCallbackSecret: secret, grillSessionId: 'grl_1' }, { dir });

      const raw = JSON.stringify({ session_id: 'grl_1', status: 'cooked', spec_path: '/specs/route.md' });
      const good = await invoke(handler, {
        method: 'POST',
        url: `/agents/api/approvals/${approval.id}/grill-callback`,
        headers: { 'x-grill-signature': sign(secret, raw) },
        body: raw,
      });
      assert.equal(good.status, 200);
      const stored = approvals.getApproval(approval.id, { dir });
      assert.equal(stored.grillSpecPath, '/specs/route.md');
      assert.equal(stored.status, 'pending');

      const bad = await invoke(handler, {
        method: 'POST',
        url: `/agents/api/approvals/${approval.id}/grill-callback`,
        headers: { 'x-grill-signature': sign('nope', raw) },
        body: raw,
      });
      assert.equal(bad.status, 401);

      const missing = await invoke(handler, {
        method: 'POST',
        url: '/agents/api/approvals/apr_missing/grill-callback',
        headers: { 'x-grill-signature': sign(secret, raw) },
        body: raw,
      });
      assert.equal(missing.status, 404);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

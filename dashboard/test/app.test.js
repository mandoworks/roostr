'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { loadConfig } = require('../src/config');
const { createSecretStore } = require('../src/secrets');
const { createAuthService } = require('../src/auth');
const { createHerdrClient } = require('../src/herdr');
const { createRateLimiter } = require('../src/ratelimit');
const { createAuditLogger } = require('../src/audit');
const { createApp } = require('../src/app');

function makeMockReq({ method = 'GET', url = '/agents/', headers = {}, body = '', remoteAddress = '127.0.0.1' }) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = {};
  for (const [k, v] of Object.entries(headers)) {
    req.headers[k.toLowerCase()] = v;
  }
  req.socket = { remoteAddress };
  req.destroy = () => {};

  process.nextTick(() => {
    if (body !== undefined && body !== null && body !== '') {
      req.emit('data', Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)));
    }
    req.emit('end');
  });

  return req;
}

function invokeHandler(handler, reqOpts) {
  return new Promise((resolve, reject) => {
    const req = makeMockReq(reqOpts);
    const headers = {};
    const chunks = [];
    const res = new EventEmitter();
    res.statusCode = 200;
    res.headersSent = false;
    res.setHeader = (name, value) => {
      headers[name.toLowerCase()] = value;
    };
    res.getHeader = (name) => headers[name.toLowerCase()];
    res.write = (chunk) => {
      res.headersSent = true;
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    };
    res.end = (chunk) => {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      res.headersSent = true;
      res.emit('finish');
      resolve({
        status: res.statusCode,
        headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
    };
    res.destroy = () => {
      resolve({
        status: res.statusCode,
        headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
    };

    try {
      handler(req, res);
    } catch (err) {
      reject(err);
    }
  });
}

function createHarness(opts = {}) {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-dash-app-'));
  const configDir = path.join(tmpBase, 'config');
  const staticDir = path.join(tmpBase, 'static');
  const roostrStateDir = path.join(tmpBase, 'roostr-state');
  const roostrRepoDir = path.join(tmpBase, 'roostr-repo');
  const statusPath = path.join(tmpBase, 'status.json');
  fs.mkdirSync(staticDir, { recursive: true });
  fs.mkdirSync(roostrStateDir, { recursive: true });
  fs.mkdirSync(roostrRepoDir, { recursive: true });
  fs.writeFileSync(path.join(staticDir, 'index.html'), '<h1>Agents Index</h1>');

  const config = loadConfig({
    PORT: '8960',
    RP_ID: 'example.ts.net',
    ORIGIN: 'https://example.ts.net',
    STATIC_DIR: staticDir,
    ROOSTR_STATE_DIR: roostrStateDir,
    ROOSTR_REPO_DIR: roostrRepoDir,
    AGENT_STATUS_PATH: statusPath,
    PIORELAY_BASE: opts.piorelayBase || 'http://127.0.0.1:3016/api/v1',
    ROOSTR_DASHBOARD_CONFIG_DIR: configDir,
    ALLOW_ADD_CREDENTIAL: opts.allowAddCredential ? '1' : '0',
  });

  const store = createSecretStore(config.configDir);

  const mockWebAuthn = {
    async generateRegistrationOptions(params) {
      return {
        rp: { name: params.rpName, id: params.rpID },
        user: { id: 'dXNlcg', name: params.userName, displayName: params.userDisplayName },
        challenge: 'reg-challenge-1',
        pubKeyCredParams: [{ alg: -7, type: 'public-key' }],
      };
    },
    async verifyRegistrationResponse(params) {
      if (params.response && params.response.fail) {
        return { verified: false };
      }
      return {
        verified: true,
        registrationInfo: {
          credential: {
            id: params.response.id || 'cred-abc',
            publicKey: new Uint8Array([1, 2, 3, 4]),
            counter: 0,
            transports: ['internal'],
          },
        },
      };
    },
    async generateAuthenticationOptions(params) {
      return {
        challenge: 'auth-challenge-1',
        rpId: params.rpID,
        allowCredentials: params.allowCredentials,
      };
    },
    async verifyAuthenticationResponse(params) {
      if (params.response && params.response.fail) {
        return { verified: false };
      }
      return {
        verified: true,
        authenticationInfo: {
          credentialID: params.credential.id,
          newCounter: params.credential.counter + 1,
        },
      };
    },
  };

  const auth = createAuthService({ config, store, webauthn: mockWebAuthn });

  const herdrCalls = [];
  let nowMs = 10000;
  const sampleSnapshot = {
    id: 'cli:api:snapshot',
    result: {
      snapshot: {
        workspaces: [{ workspace_id: 'w1', label: 'roostr', number: 1, focused: true }],
        tabs: [{ tab_id: 'w1:t1', workspace_id: 'w1', label: '1', number: 1, focused: true }],
        panes: [{ pane_id: 'w1:p1', workspace_id: 'w1', tab_id: 'w1:t1', focused: true, label: 'dev' }],
        agents: [
          {
            pane_id: 'w1:p1',
            workspace_id: 'w1',
            tab_id: 'w1:t1',
            agent: 'claude',
            agent_status: 'blocked',
            name: 'miguel',
            focused: true,
          },
        ],
      },
    },
  };

  let failNextHerdr = null;
  const mockExecFile = (bin, args, execOpts, cb) => {
    herdrCalls.push({ bin, args, execOpts });
    if (failNextHerdr) {
      const msg = failNextHerdr;
      failNextHerdr = null;
      const err = new Error('Command failed');
      return cb(err, '', `${msg}\nsecond line ignored\n`);
    }
    if (args[0] === 'api' && args[1] === 'snapshot') {
      return cb(null, JSON.stringify(sampleSnapshot), '');
    }
    if (args[0] === 'pane' && args[1] === 'read') {
      return cb(null, 'Allow tool? (y/n)\n', '');
    }
    if (args[0] === 'pane' && args[1] === 'split') {
      return cb(null, JSON.stringify({ pane_id: 'w1:p2' }), '');
    }
    return cb(null, '', '');
  };

  const herdr = createHerdrClient({
    herdrBin: config.herdrBin,
    timeoutMs: config.herdrTimeoutMs,
    cacheTtlMs: 1000,
    execFile: mockExecFile,
    now: () => nowMs,
  });

  const rateLimiter = createRateLimiter({ maxRequests: 20, windowMs: 10000 });
  const audit = createAuditLogger(store.auditPath);
  const handler = createApp({ config, store, auth, herdr, rateLimiter, audit, fetch: opts.fetch, execFile: opts.execFile, registryDeps: opts.registryDeps, approvalsDeps: opts.approvalsDeps });

  return {
    tmpBase,
    config,
    store,
    herdrCalls,
    setNow: (v) => {
      nowMs = v;
    },
    setFailNextHerdr: (msg) => {
      failNextHerdr = msg;
    },
    handler,
    cleanup: () => fs.rmSync(tmpBase, { recursive: true, force: true }),
  };
}

describe('dashboard herdr client and HTTP app', () => {
  it('enforces 0600 secrets, bootstrap lockdown, registration, token rotation, and session cookie', async () => {
    const h = createHarness();
    try {
      const token = h.store.getEnrollToken();
      assert.equal(token.length, 64);

      const secretMode = fs.statSync(h.store.sessionSecretPath).mode & 0o777;
      const enrollMode = fs.statSync(h.store.enrollTokenPath).mode & 0o777;
      assert.equal(secretMode, 0o600);
      assert.equal(enrollMode, 0o600);

      // Before enrollment, other pages and setup with wrong token are blocked
      const badSetup = await invokeHandler(h.handler, { url: '/agents/auth/setup?token=wrong' });
      assert.equal(badSetup.status, 403);

      const indexBlocked = await invokeHandler(h.handler, { url: '/agents/' });
      assert.equal(indexBlocked.status, 403);

      const loginBlocked = await invokeHandler(h.handler, { url: '/agents/auth/login' });
      assert.equal(loginBlocked.status, 403);

      const apiBlocked = await invokeHandler(h.handler, { url: '/agents/api/state' });
      assert.equal(apiBlocked.status, 403);

      // Valid setup token serves setup page
      const goodSetup = await invokeHandler(h.handler, { url: `/agents/auth/setup?token=${token}` });
      assert.equal(goodSetup.status, 200);
      assert.match(goodSetup.body, /Enroll Passkey/);

      // POST without CSRF/Origin is rejected
      const noCsrf = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/auth/register/options',
        headers: { origin: h.config.origin },
        body: { token },
      });
      assert.equal(noCsrf.status, 403);

      const badOrigin = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/auth/register/options',
        headers: { 'x-roostr-csrf': '1', origin: 'https://evil.example' },
        body: { token },
      });
      assert.equal(badOrigin.status, 403);

      // Complete registration
      const regOpts = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/auth/register/options',
        headers: { 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { token, label: 'TestPhone' },
      });
      assert.equal(regOpts.status, 200);
      const { challengeId } = JSON.parse(regOpts.body);

      const regVerify = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/auth/register/verify',
        headers: { 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { token, challengeId, label: 'TestPhone', response: { id: 'cred-1' } },
      });
      assert.equal(regVerify.status, 200);

      const setCookie = regVerify.headers['set-cookie'];
      assert.ok(setCookie);
      assert.match(setCookie, /HttpOnly/);
      assert.match(setCookie, /Secure/);
      assert.match(setCookie, /SameSite=Lax/);
      assert.match(setCookie, /Max-Age=43200/);

      const credMode = fs.statSync(h.store.credentialsPath).mode & 0o777;
      assert.equal(credMode, 0o600);

      // Token rotated and second registration refused
      const newToken = h.store.getEnrollToken();
      assert.notEqual(newToken, token);

      const secondSetup = await invokeHandler(h.handler, { url: `/agents/auth/setup?token=${newToken}` });
      assert.equal(secondSetup.status, 403);

      // Unauthenticated requests now redirect pages -> login, 401 for API
      const unauthPage = await invokeHandler(h.handler, { url: '/agents/control/' });
      assert.equal(unauthPage.status, 302);
      assert.match(unauthPage.headers.location, /^\/agents\/auth\/login\?next=/);

      const unauthApi = await invokeHandler(h.handler, { url: '/agents/api/state' });
      assert.equal(unauthApi.status, 401);

      // Authenticated access works with the issued cookie
      const cookiePair = setCookie.split(';')[0];
      const staticRes = await invokeHandler(h.handler, {
        url: '/agents/',
        headers: { cookie: cookiePair },
      });
      assert.equal(staticRes.status, 200);
      assert.match(staticRes.body, /Agents Index/);
    } finally {
      h.cleanup();
    }
  });

  it('handles Herdr API routes, caching, argv allowlist, audit log, 502 errors, and 429 rate limits', async () => {
    const h = createHarness();
    try {
      const token = h.store.getEnrollToken();
      const optRes = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/auth/register/options',
        headers: { 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { token },
      });
      const { challengeId } = JSON.parse(optRes.body);
      const verRes = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/auth/register/verify',
        headers: { 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { token, challengeId, response: { id: 'cred-1' } },
      });
      const cookie = verRes.headers['set-cookie'].split(';')[0];

      // GET /agents/api/state caches for <= 1s
      const s1 = await invokeHandler(h.handler, { url: '/agents/api/state', headers: { cookie } });
      assert.equal(s1.status, 200);
      const s2 = await invokeHandler(h.handler, { url: '/agents/api/state', headers: { cookie } });
      assert.equal(s2.status, 200);
      assert.equal(h.herdrCalls.length, 1);

      h.setNow(11500);
      const s3 = await invokeHandler(h.handler, { url: '/agents/api/state', headers: { cookie } });
      assert.equal(s3.status, 200);
      assert.equal(h.herdrCalls.length, 2);
      assert.deepEqual(h.herdrCalls[0].args, ['api', 'snapshot']);
      assert.equal(h.herdrCalls[0].execOpts.timeout, 10000);

      // GET /agents/api/pane/<paneId>?lines=500 caps at 120
      const paneRes = await invokeHandler(h.handler, {
        url: '/agents/api/pane/w1:p1?lines=500',
        headers: { cookie },
      });
      assert.equal(paneRes.status, 200);
      assert.deepEqual(JSON.parse(paneRes.body), { text: 'Allow tool? (y/n)\n' });
      assert.deepEqual(h.herdrCalls[2].args, ['pane', 'read', 'w1:p1', '--source', 'visible', '--lines', '120']);

      // POST /agents/api/pane/<paneId>/keys
      const keysRes = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/pane/w1:p1/keys',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { keys: ['enter'] },
      });
      assert.equal(keysRes.status, 200);
      assert.deepEqual(h.herdrCalls[3].args, ['pane', 'send-keys', 'w1:p1', 'enter']);

      // POST /agents/api/pane/<paneId>/prompt resolves agent name from snapshot
      const promptRes = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/pane/w1:p1/prompt',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { text: 'run tests now' },
      });
      assert.equal(promptRes.status, 200);
      assert.deepEqual(h.herdrCalls[4].args, ['agent', 'prompt', 'miguel', 'run tests now']);

      // Leading '-' in prompt text is prefixed with space to prevent CLI flag injection
      const dashPromptRes = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/pane/w1:p1/prompt',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { text: '--wait' },
      });
      assert.equal(dashPromptRes.status, 200);
      assert.deepEqual(h.herdrCalls[5].args, ['agent', 'prompt', 'miguel', ' --wait']);

      // POST /agents/api/pane/<paneId>/close requires matching confirm
      const badClose = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/pane/w1:p1/close',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { confirm: 'wrong' },
      });
      assert.equal(badClose.status, 400);

      const okClose = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/pane/w1:p1/close',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { confirm: 'w1:p1' },
      });
      assert.equal(okClose.status, 200);
      assert.deepEqual(h.herdrCalls[6].args, ['pane', 'close', 'w1:p1']);

      // Rename pane and clear label
      const okRename = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/pane/w1:p1/rename',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { label: 'Nora · garden' },
      });
      assert.equal(okRename.status, 200);
      assert.deepEqual(h.herdrCalls[7].args, ['pane', 'rename', 'w1:p1', 'Nora · garden']);

      const okClearRename = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/pane/w1:p1/rename',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { label: '' },
      });
      assert.equal(okClearRename.status, 200);
      assert.deepEqual(h.herdrCalls[8].args, ['pane', 'rename', 'w1:p1', '--clear']);

      // Start fresh agent (and reject disallowed kind)
      const badStart = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/pane/w1:p1/start',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { name: 'nora', kind: 'sh' },
      });
      assert.equal(badStart.status, 400);

      const okStart = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/pane/w1:p1/start',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { name: 'nora', kind: 'opencode' },
      });
      assert.equal(okStart.status, 200);
      assert.deepEqual(h.herdrCalls[9].args, ['agent', 'start', 'nora', '--kind', 'opencode', '--pane', 'w1:p1']);

      // Audit log contains entries with no cookies/secrets
      const auditRes = await invokeHandler(h.handler, { url: '/agents/api/audit', headers: { cookie } });
      assert.equal(auditRes.status, 200);
      const { entries } = JSON.parse(auditRes.body);
      assert.ok(entries.length >= 6);
      assert.equal(entries[0].action, 'pane.start');

      // Herdr failure returns 502 with first line of stderr
      h.setFailNextHerdr('agent_blocked: pane waiting for approval');
      const failRes = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/pane/w1:p1/keys',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { keys: ['esc'] },
      });
      assert.equal(failRes.status, 502);
      assert.deepEqual(JSON.parse(failRes.body), { error: 'agent_blocked: pane waiting for approval' });

      // Rate limit triggers 429 after 20 API calls per 10s
      let got429 = false;
      for (let i = 0; i < 20; i += 1) {
        const r = await invokeHandler(h.handler, {
          url: '/agents/api/auth/me',
          headers: { cookie, 'x-forwarded-for': '100.64.0.9' },
        });
        if (r.status === 429) {
          got429 = true;
          break;
        }
      }
      assert.equal(got429, false); // 20th request is allowed
      const limited = await invokeHandler(h.handler, {
        url: '/agents/api/auth/me',
        headers: { cookie, 'x-forwarded-for': '100.64.0.9' },
      });
      assert.equal(limited.status, 429);
    } finally {
      h.cleanup();
    }
  });

  it('serves control UI assets, clears cookie on logout, and supports real @simplewebauthn/server options', async () => {
    const h = createHarness({ allowAddCredential: true });
    try {
      const token1 = h.store.getEnrollToken();
      const opt1 = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/auth/register/options',
        headers: { 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { token: token1 },
      });
      const ver1 = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/auth/register/verify',
        headers: { 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { token: token1, challengeId: JSON.parse(opt1.body).challengeId, response: { id: 'cred-1' } },
      });
      const cookie = ver1.headers['set-cookie'].split(';')[0];

      // Serve control UI files when authenticated
      const ctrlHtml = await invokeHandler(h.handler, { url: '/agents/control/', headers: { cookie } });
      assert.equal(ctrlHtml.status, 200);
      assert.match(ctrlHtml.body, /Herdr Control/);

      const ctrlJs = await invokeHandler(h.handler, { url: '/agents/control/app.js', headers: { cookie } });
      assert.equal(ctrlJs.status, 200);

      const namesHtml = await invokeHandler(h.handler, { url: '/agents/names.html', headers: { cookie } });
      assert.equal(namesHtml.status, 200);
      assert.match(namesHtml.body, /Orchestrator Names/);

      const namesSet = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/names/override',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { slug: 'roosty', name: 'Roosty Argon' },
      });
      assert.equal(namesSet.status, 200);
      assert.equal(JSON.parse(namesSet.body).names.overrides.roosty.name, 'Roosty Argon');

      const namesGet = await invokeHandler(h.handler, { url: '/agents/api/names', headers: { cookie } });
      assert.equal(namesGet.status, 200);
      assert.equal(JSON.parse(namesGet.body).names.overrides.roosty.name, 'Roosty Argon');

      // ALLOW_ADD_CREDENTIAL=1 permits second passkey with rotated token
      const token2 = h.store.getEnrollToken();
      const opt2 = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/auth/register/options',
        headers: { 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { token: token2 },
      });
      assert.equal(opt2.status, 200);

      // Logout clears session cookie
      const logoutRes = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/auth/logout',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: {},
      });
      assert.equal(logoutRes.status, 200);
      assert.match(logoutRes.headers['set-cookie'], /Max-Age=0/);

      // Real @simplewebauthn/server option generation
      const realAuth = createAuthService({ config: h.config, store: h.store });
      const realReg = await realAuth.beginRegistration(token2, 'MacBook');
      assert.equal(realReg.ok, true);
      assert.equal(realReg.options.rp.id, 'example.ts.net');
      assert.ok(typeof realReg.options.challenge === 'string' && realReg.options.challenge.length > 10);

      const realLogin = await realAuth.beginLogin();
      assert.equal(realLogin.ok, true);
      assert.equal(realLogin.options.rpId, 'example.ts.net');
      assert.equal(realLogin.options.allowCredentials.length, 1);
    } finally {
      h.cleanup();
    }
  });

  it('validates CSRF, bad JSON, rename, and start edge cases (400/403/413/502)', async () => {
    const h = createHarness();
    try {
      const token = h.store.getEnrollToken();
      const opt = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/auth/register/options',
        headers: { 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { token },
      });
      const ver = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/auth/register/verify',
        headers: { 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { token, challengeId: JSON.parse(opt.body).challengeId, response: { id: 'cred-1' } },
      });
      const cookie = ver.headers['set-cookie'].split(';')[0];

      // CSRF / Origin rejections on rename, start, and names endpoints
      for (const ep of [
        '/agents/api/pane/w1:p1/rename',
        '/agents/api/pane/w1:p1/start',
        '/agents/api/names/override',
        '/agents/api/names/orchestrator',
        '/agents/api/names/revert',
      ]) {
        const missingCsrf = await invokeHandler(h.handler, {
          method: 'POST',
          url: ep,
          headers: { cookie, origin: h.config.origin, 'x-forwarded-for': '100.64.0.10' },
          body: {},
        });
        assert.equal(missingCsrf.status, 403, `expected 403 without CSRF on ${ep}`);

        const badOrigin = await invokeHandler(h.handler, {
          method: 'POST',
          url: ep,
          headers: { cookie, 'x-roostr-csrf': '1', origin: 'https://evil.example', 'x-forwarded-for': '100.64.0.10' },
          body: {},
        });
        assert.equal(badOrigin.status, 403, `expected 403 on bad origin for ${ep}`);
      }

      // Bad JSON, non-object JSON, and oversized body
      const malformed = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/pane/w1:p1/rename',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin, 'x-forwarded-for': '100.64.0.11' },
        body: '{not-json',
      });
      assert.equal(malformed.status, 400);
      assert.match(malformed.body, /invalid JSON body/);

      const arrayBody = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/names/override',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin, 'x-forwarded-for': '100.64.0.11' },
        body: '["not","an","object"]',
      });
      assert.equal(arrayBody.status, 400);
      assert.match(arrayBody.body, /JSON body must be an object/);

      const oversized = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/pane/w1:p1/rename',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin, 'x-forwarded-for': '100.64.0.11' },
        body: JSON.stringify({ label: 'a'.repeat(70 * 1024) }),
      });
      assert.equal(oversized.status, 413);

      // Rename validation & Herdr 502
      const badPaneRename = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/pane/bad-pane/rename',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin, 'x-forwarded-for': '100.64.0.12' },
        body: { label: 'ok' },
      });
      assert.equal(badPaneRename.status, 400);

      const badLabelType = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/pane/w1:p1/rename',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin, 'x-forwarded-for': '100.64.0.12' },
        body: {},
      });
      assert.equal(badLabelType.status, 400);

      const badLabelCtrl = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/pane/w1:p1/rename',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin, 'x-forwarded-for': '100.64.0.12' },
        body: { label: 'bad\nlabel' },
      });
      assert.equal(badLabelCtrl.status, 400);

      const tooLongLabel = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/pane/w1:p1/rename',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin, 'x-forwarded-for': '100.64.0.12' },
        body: { label: 'x'.repeat(81) },
      });
      assert.equal(tooLongLabel.status, 400);

      const dashLabel = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/pane/w1:p1/rename',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin, 'x-forwarded-for': '100.64.0.12' },
        body: { label: '--clear' },
      });
      assert.equal(dashLabel.status, 400);

      const dashPaneRename = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/pane/--help:p1/rename',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin, 'x-forwarded-for': '100.64.0.12' },
        body: { label: 'ok' },
      });
      assert.equal(dashPaneRename.status, 400);

      h.setFailNextHerdr('pane not found');
      const herdrFailRename = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/pane/w1:p1/rename',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin, 'x-forwarded-for': '100.64.0.12' },
        body: { label: 'valid' },
      });
      assert.equal(herdrFailRename.status, 502);

      // Start validation & Herdr 502
      const badStartName = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/pane/w1:p1/start',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin, 'x-forwarded-for': '100.64.0.13' },
        body: { name: 'BadName', kind: 'codex' },
      });
      assert.equal(badStartName.status, 400);

      const missingStartKind = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/pane/w1:p1/start',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin, 'x-forwarded-for': '100.64.0.13' },
        body: { name: 'nora' },
      });
      assert.equal(missingStartKind.status, 400);

      const codexStart = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/pane/w1:p1/start',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin, 'x-forwarded-for': '100.64.0.13' },
        body: { name: 'nora', kind: 'codex' },
      });
      assert.equal(codexStart.status, 200);

      h.setFailNextHerdr('pane busy');
      const herdrFailStart = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/pane/w1:p1/start',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin, 'x-forwarded-for': '100.64.0.13' },
        body: { name: 'nora', kind: 'gemini' },
      });
      assert.equal(herdrFailStart.status, 502);
    } finally {
      h.cleanup();
    }
  });

  it('validates names API auth, overrides, orchestrators, and revert edge cases (400/401/404/409)', async () => {
    const h = createHarness();
    try {
      const token = h.store.getEnrollToken();
      const opt = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/auth/register/options',
        headers: { 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { token },
      });
      const ver = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/auth/register/verify',
        headers: { 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { token, challengeId: JSON.parse(opt.body).challengeId, response: { id: 'cred-1' } },
      });
      const cookie = ver.headers['set-cookie'].split(';')[0];

      // Unauthenticated names routes
      const unauthNamesApi = await invokeHandler(h.handler, { url: '/agents/api/names' });
      assert.equal(unauthNamesApi.status, 401);
      const unauthNamesPage = await invokeHandler(h.handler, { url: '/agents/names.html' });
      assert.equal(unauthNamesPage.status, 302);
      assert.match(unauthNamesPage.headers.location, /^\/agents\/auth\/login\?next=/);

      // Names API validation and lifecycle (override, orchestrator, revert)
      const badSlugOv = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/names/override',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { slug: 'Bad Slug', name: 'Name' },
      });
      assert.equal(badSlugOv.status, 400);

      const badNameOv = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/names/override',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { slug: 'roosty', name: 'bad\x00name' },
      });
      assert.equal(badNameOv.status, 400);

      const setOv = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/names/override',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { slug: 'roosty', name: 'Roosty Argon' },
      });
      assert.equal(setOv.status, 200);
      const historyId = JSON.parse(setOv.body).names.history[0].id;

      const clearOv = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/names/override',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { slug: 'roosty', name: '   ' },
      });
      assert.equal(clearOv.status, 200);
      assert.equal(JSON.parse(clearOv.body).names.overrides.roosty, undefined);

      const badOrch = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/names/orchestrator',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { slug: 'BAD!', enabled: true },
      });
      assert.equal(badOrch.status, 400);

      const badBoolOrch = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/names/orchestrator',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { slug: 'roosty', enabled: 'false' },
      });
      assert.equal(badBoolOrch.status, 400);

      const crlfNext = await invokeHandler(h.handler, {
        method: 'GET',
        url: '/agents/names.html?next=/agents/%0d%0aSet-Cookie:%20x=1',
      });
      assert.equal(crlfNext.status, 302);
      assert.equal(crlfNext.headers.location, '/agents/auth/login?next=%2Fagents%2Fnames.html%3Fnext%3D%2Fagents%2F%250d%250aSet-Cookie%3A%2520x%3D1');

      const crlfLogin = await invokeHandler(h.handler, {
        method: 'GET',
        url: '/agents/auth/login?next=%2Fagents%2Fcontrol%2F%0d%0aSet-Cookie%3A%20x%3D1',
        headers: { cookie },
      });
      assert.equal(crlfLogin.status, 302);
      assert.equal(crlfLogin.headers.location, '/agents/control/');

      const addOrch = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/names/orchestrator',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { slug: 'roosty', enabled: true },
      });
      assert.equal(addOrch.status, 200);
      assert.deepEqual(JSON.parse(addOrch.body).names.orchestrators, ['roosty']);

      const rmOrch = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/names/orchestrator',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { slug: 'roosty', enabled: false },
      });
      assert.equal(rmOrch.status, 200);
      assert.deepEqual(JSON.parse(rmOrch.body).names.orchestrators, []);

      // Revert latest (clear -> restores Roosty Argon)
      const revLatest = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/names/revert',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: {},
      });
      assert.equal(revLatest.status, 200);
      assert.equal(JSON.parse(revLatest.body).names.overrides.roosty.name, 'Roosty Argon');

      // Revert specific historyId -> removes Roosty Argon
      const revById = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/names/revert',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { historyId },
      });
      assert.equal(revById.status, 200);
      assert.equal(JSON.parse(revById.body).names.overrides.roosty, undefined);

      // Double-revert same id returns 409, and auto-revert when empty returns 404
      const dupRevById = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/names/revert',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { historyId },
      });
      assert.equal(dupRevById.status, 409);

      const noMoreRev = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/names/revert',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: {},
      });
      assert.equal(noMoreRev.status, 404);
    } finally {
      h.cleanup();
    }
  });

  it('handles sessions recovery, pane start options, pane split, muse snapshot, and muse messaging', async () => {
    const relayRequests = [];
    let relayMode = 'ok';
    const mockFetch = async (url, init) => {
      relayRequests.push({ url, init, body: JSON.parse(init.body) });
      if (relayMode === 'network-error') {
        throw new Error('connect ECONNREFUSED');
      }
      if (relayMode === 'http-500') {
        return {
          ok: false,
          status: 500,
          async text() {
            return JSON.stringify({ error: 'relay down' });
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ id: 'msg-123', status: 'queued' });
        },
      };
    };

    const h = createHarness({ fetch: mockFetch });
    try {
      // Populate recovery snapshot files
      fs.writeFileSync(
        path.join(h.config.roostrStateDir, 'sessions.json'),
        JSON.stringify([{ paneId: 'w2:p1', agent: 'claude', session: 'sess-1', model: 'sonnet' }])
      );
      const backupWsDir = path.join(h.config.roostrStateDir, 'backups', 'w2');
      fs.mkdirSync(backupWsDir, { recursive: true });
      fs.writeFileSync(
        path.join(backupWsDir, 'v1.json'),
        JSON.stringify({
          workspaceId: 'w2',
          label: 'doma',
          version: 1,
          capturedAt: '2026-11-16T10:00:00.000Z',
          panes: [{ paneId: 'w2:p1', agent: 'claude' }],
        })
      );
      const orchDir = path.join(h.config.roostrRepoDir, 'docs', 'orchestration');
      fs.mkdirSync(path.join(orchDir, 'handoffs'), { recursive: true });
      fs.mkdirSync(path.join(orchDir, 'reports'), { recursive: true });
      fs.writeFileSync(
        path.join(orchDir, 'tasks.json'),
        JSON.stringify({ version: 1, plan: 'docs/orchestration-plan.md', tasks: [{ id: 't1', status: 'done' }] })
      );
      fs.writeFileSync(path.join(orchDir, 'handoffs', 'h1.md'), '# Handoff 1');
      fs.writeFileSync(path.join(orchDir, 'reports', 'r1.md'), '# Report 1');

      // Populate Muse static files + status + names override
      fs.mkdirSync(path.join(h.config.staticDir, 'workers'), { recursive: true });
      fs.writeFileSync(
        path.join(h.config.staticDir, 'data.json'),
        JSON.stringify({
          generated_epoch: 1794835050,
          stamp_ast: '09:17 AM AST',
          roman_desk: {
            chat_id: 'roman-chat-1',
            chat_title: 'Main chat',
            last_activity_ast: '09:13 AM AST',
            tokens_in_today: 100,
            tokens_out_today: 50,
          },
          tier1: [
            {
              id: 'engy',
              name: 'Engy',
              emoji: '✍️',
              role: 'Copywriter',
              cls: 'done',
              current_task: 'Drafting',
              next_task: 'Review',
              blocker: null,
              tasks: [{ title: 't1', status: 'done' }],
              docs: [{ file: 'SOUL.md', words: 100 }],
              bank: 'coding-agent::engy',
            },
          ],
          tier2: [{ label: 'free-model-radar', status: 'running' }],
        })
      );
      fs.writeFileSync(
        path.join(h.config.staticDir, 'workers', 'workers.muse.json'),
        JSON.stringify({
          schema: 1,
          host: 'muse',
          workers: [
            {
              pane_id: 'muse:engy',
              agent: 'engy',
              state: 'working',
              task: 'Shadow-draft',
              model: 'ipnext/avocado-5.16-v1',
              tokens: 42,
              session: 'engy-sess-1',
            },
          ],
        })
      );
      fs.writeFileSync(
        h.config.statusPath,
        JSON.stringify({
          generated_epoch: 1794835418,
          agents: {
            engy: { agent: 'engy', state: 'working', label: 'Active copy', at_ast: '09:20 AM AST' },
          },
        })
      );
      fs.writeFileSync(
        h.config.namesPath,
        JSON.stringify({
          schema: 1,
          orchestrators: ['engy'],
          overrides: { engy: { name: 'Engy Prime' } },
          history: [],
        })
      );

      // Enroll and authenticate
      const token = h.store.getEnrollToken();
      const regOpts = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/auth/register/options',
        headers: { 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { token, label: 'Test Mac' },
      });
      assert.equal(regOpts.status, 200);
      const { challengeId } = JSON.parse(regOpts.body);
      const regVerify = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/auth/register/verify',
        headers: { 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { token, challengeId, response: { id: 'cred-1' }, label: 'Test Mac' },
      });
      assert.equal(regVerify.status, 200);
      const cookie = regVerify.headers['set-cookie'].split(';')[0];

      // 1. GET /agents/api/sessions
      const sessionsRes = await invokeHandler(h.handler, {
        method: 'GET',
        url: '/agents/api/sessions',
        headers: { cookie },
      });
      assert.equal(sessionsRes.status, 200);
      const sessionsBody = JSON.parse(sessionsRes.body);
      assert.equal(sessionsBody.sessions.length, 1);
      assert.equal(sessionsBody.sessions[0].paneId, 'w2:p1');
      assert.equal(sessionsBody.backups.length, 1);
      assert.equal(sessionsBody.backups[0].workspaceId, 'w2');
      assert.equal(sessionsBody.backups[0].paneCount, 1);
      assert.equal(sessionsBody.orchestration.tasks.length, 1);
      assert.equal(sessionsBody.orchestration.handoffs[0].file, 'h1.md');
      assert.equal(sessionsBody.orchestration.reports[0].file, 'r1.md');

      // 2. POST /agents/api/pane/:id/start with session, model, effort
      const startClaude = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/pane/w1%3Ap1/start',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: {
          name: 'nora',
          kind: 'claude',
          session: 'sess-abc',
          model: 'claude-sonnet-4-5',
          effort: 'high',
        },
      });
      assert.equal(startClaude.status, 200);
      assert.deepEqual(h.herdrCalls[h.herdrCalls.length - 1].args, [
        'agent',
        'start',
        'nora',
        '--kind',
        'claude',
        '--pane',
        'w1:p1',
        '--',
        '--resume',
        'sess-abc',
        '--model',
        'claude-sonnet-4-5',
        '--effort',
        'high',
      ]);

      const startOpencode = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/pane/w1%3Ap1/start',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: {
          name: 'kilo-1',
          kind: 'opencode',
          session: 'oc-1',
          model: 'openrouter/free',
          effort: 'medium',
        },
      });
      assert.equal(startOpencode.status, 200);
      assert.deepEqual(h.herdrCalls[h.herdrCalls.length - 1].args, [
        'agent',
        'start',
        'kilo-1',
        '--kind',
        'opencode',
        '--pane',
        'w1:p1',
        '--',
        '--session',
        'oc-1',
        '--model',
        'openrouter/free',
      ]);

      const startAgy = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/pane/w1%3Ap1/start',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: {
          name: 'agy-1',
          kind: 'agy',
          session: 'conv-1',
          model: 'gemini-4-hydrogen-medium',
          effort: 'xhigh',
        },
      });
      assert.equal(startAgy.status, 200);
      assert.deepEqual(h.herdrCalls[h.herdrCalls.length - 1].args, [
        'agent',
        'start',
        'agy-1',
        '--kind',
        'agy',
        '--pane',
        'w1:p1',
        '--',
        '--conversation',
        'conv-1',
        '--model',
        'gemini-4-hydrogen-medium',
        '--effort',
        'xhigh',
      ]);

      const badStart = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/pane/w1%3Ap1/start',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { name: 'nora', kind: 'claude', effort: 'invalid' },
      });
      assert.equal(badStart.status, 400);

      // 3. POST /agents/api/pane/:id/split
      const splitRes = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/pane/w1%3Ap1/split',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: {
          direction: 'down',
          cwd: '/tmp/work',
          startAgent: {
            name: 'valentin',
            kind: 'agy',
            model: 'gemini-4-hydrogen-medium',
          },
        },
      });
      assert.equal(splitRes.status, 200);
      assert.deepEqual(JSON.parse(splitRes.body), { ok: true, paneId: 'w1:p2' });
      const lastTwo = h.herdrCalls.slice(-2).map((c) => c.args);
      assert.deepEqual(lastTwo[0], [
        'pane',
        'split',
        '--pane',
        'w1:p1',
        '--direction',
        'down',
        '--cwd',
        '/tmp/work',
        '--no-focus',
      ]);
      assert.deepEqual(lastTwo[1], [
        'agent',
        'start',
        'valentin',
        '--kind',
        'agy',
        '--pane',
        'w1:p2',
        '--',
        '--model',
        'gemini-4-hydrogen-medium',
      ]);

      const badSplit = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/pane/w1%3Ap1/split',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { direction: 'up' },
      });
      assert.equal(badSplit.status, 400);

      // 4. GET /agents/api/muse
      const museRes = await invokeHandler(h.handler, {
        method: 'GET',
        url: '/agents/api/muse',
        headers: { cookie },
      });
      assert.equal(museRes.status, 200);
      const museBody = JSON.parse(museRes.body);
      assert.equal(museBody.romanDesk.chat_id, 'roman-chat-1');
      assert.equal(museBody.tier2.length, 1);
      assert.equal(museBody.agents.length, 2);
      const roman = museBody.agents.find((a) => a.slug === 'roman');
      assert.equal(roman.isOrchestrator, true);
      assert.equal(roman.tokensToday, 150);
      const engy = museBody.agents.find((a) => a.slug === 'engy');
      assert.equal(engy.name, 'Engy Prime');
      assert.equal(engy.sourceName, 'Engy');
      assert.equal(engy.overrideName, 'Engy Prime');
      assert.equal(engy.isOrchestrator, true);
      assert.equal(engy.model, 'ipnext/avocado-5.16-v1');
      assert.equal(engy.session, 'engy-sess-1');
      assert.equal(engy.state, 'working');

      // 5. POST /agents/api/muse/message
      const msgRes = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/muse/message',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: {
          to: 'engy',
          subject: 'Check slide 3',
          body: 'Please update the headline',
        },
      });
      assert.equal(msgRes.status, 200);
      const msgBody = JSON.parse(msgRes.body);
      assert.equal(msgBody.ok, true);
      assert.equal(msgBody.relay.id, 'msg-123');
      assert.equal(relayRequests[0].body.to_agent, 'engy');
      assert.equal(relayRequests[0].body.project, 'muse');
      assert.equal(relayRequests[0].body.kind, 'task');

      const badMsg = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/muse/message',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { to: 'INVALID', subject: '', body: '' },
      });
      assert.equal(badMsg.status, 400);

      relayMode = 'network-error';
      const downMsg = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/muse/message',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { to: 'engy', subject: 'Ping', body: 'Hello' },
      });
      assert.equal(downMsg.status, 502);
    } finally {
      h.cleanup();
    }
  });

  it('handles backup capture, workspace/session restore, and PioRelay inbox messages APIs', async () => {
    const cliCalls = [];
    let cliMode = 'ok';
    const mockCliExecFile = (bin, args, execOpts, cb) => {
      cliCalls.push({ bin, args, execOpts });
      if (cliMode === 'fail') {
        const err = new Error('exit 1');
        return cb(err, '', 'roostr backups: herdr offline\n');
      }
      if (args.includes('capture')) {
        return cb(null, JSON.stringify({ captured: 2, workspaces: ['w1', 'w2'] }), '');
      }
      if (args.includes('backups') && args.includes('restore')) {
        return cb(null, 'restored doma *restored (2 panes)\n', '');
      }
      if (args.includes('restore')) {
        return cb(null, JSON.stringify({ restored: 1, workspace: 'w2', items: [{ paneId: 'w2:p1' }] }), '');
      }
      return cb(null, '', '');
    };

    const relayGetRequests = [];
    let relayGetMode = 'messages-obj';
    const mockFetch = async (url, init) => {
      relayGetRequests.push({ url, method: init.method });
      if (relayGetMode === 'network-error') {
        throw new Error('ECONNREFUSED');
      }
      if (relayGetMode === 'http-500') {
        return {
          ok: false,
          status: 500,
          async text() {
            return JSON.stringify({ error: 'relay unavailable' });
          },
        };
      }
      if (relayGetMode === 'items-obj') {
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              items: [
                {
                  id: 'm2',
                  from: 'roman',
                  to: 'engy',
                  subject: 'Items shape',
                  body: 'Body text',
                  project: 'muse',
                  threadId: 'th-2',
                  createdAt: '2026-11-16T12:00:00Z',
                  read: true,
                },
              ],
            });
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            messages: [
              {
                msg_id: 'm1',
                from_agent: 'pio',
                to_agent: 'engy',
                subject: 'Slide check',
                body: 'Please review',
                project: 'muse',
                thread_id: 'th-1',
                created_at: '2026-11-16T11:00:00Z',
                is_read: false,
              },
            ],
          });
        },
      };
    };

    const h = createHarness({ execFile: mockCliExecFile, fetch: mockFetch });
    try {
      const token = h.store.getEnrollToken();
      const opt = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/auth/register/options',
        headers: { 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { token },
      });
      const ver = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/auth/register/verify',
        headers: { 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { token, challengeId: JSON.parse(opt.body).challengeId, response: { id: 'cred-1' } },
      });
      const cookie = ver.headers['set-cookie'].split(';')[0];

      // 1. POST /agents/api/backups/capture
      const capRes = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/backups/capture',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: {},
      });
      assert.equal(capRes.status, 200);
      const capBody = JSON.parse(capRes.body);
      assert.equal(capBody.ok, true);
      assert.equal(capBody.captured.captured, 2);
      assert.equal(cliCalls[0].bin, process.execPath);
      assert.deepEqual(cliCalls[0].args, [
        path.join(h.config.roostrRepoDir, 'bin', 'roostr'),
        'backups',
        'capture',
        '--json',
      ]);
      assert.equal(cliCalls[0].execOpts.timeout, 15000);
      assert.equal(cliCalls[0].execOpts.env.ROOSTR_STATE_DIR, h.config.roostrStateDir);

      cliMode = 'fail';
      const capFail = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/backups/capture',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: {},
      });
      assert.equal(capFail.status, 502);
      assert.deepEqual(JSON.parse(capFail.body), { error: 'roostr backups: herdr offline' });
      cliMode = 'ok';

      // 2. POST /agents/api/sessions/restore (sessions default + backup mode + validation)
      const badWs = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/sessions/restore',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { workspace: '--help' },
      });
      assert.equal(badWs.status, 400);

      const emptyWs = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/sessions/restore',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { workspace: '' },
      });
      assert.equal(emptyWs.status, 400);

      const badMode = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/sessions/restore',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { workspace: 'w2', mode: 'nuke' },
      });
      assert.equal(badMode.status, 400);

      const badLayout = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/sessions/restore',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { workspace: 'w2', mode: 'backup', layout: 'diagonal' },
      });
      assert.equal(badLayout.status, 400);

      const restSessions = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/sessions/restore',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { workspace: 'w2' },
      });
      assert.equal(restSessions.status, 200);
      const restSessionsBody = JSON.parse(restSessions.body);
      assert.equal(restSessionsBody.ok, true);
      assert.equal(restSessionsBody.mode, 'sessions');
      assert.equal(restSessionsBody.result.restored, 1);
      assert.deepEqual(cliCalls[2].args, [
        path.join(h.config.roostrRepoDir, 'bin', 'roostr'),
        'restore',
        '--workspace',
        'w2',
        '--yes',
        '--json',
      ]);

      const restBackup = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/sessions/restore',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { workspace: 'doma', mode: 'backup', version: 2, layout: 'saved' },
      });
      assert.equal(restBackup.status, 200);
      const restBackupBody = JSON.parse(restBackup.body);
      assert.equal(restBackupBody.ok, true);
      assert.equal(restBackupBody.mode, 'backup');
      assert.match(restBackupBody.output, /restored doma/);
      assert.deepEqual(cliCalls[3].args, [
        path.join(h.config.roostrRepoDir, 'bin', 'roostr'),
        'backups',
        'restore',
        'doma',
        '--yes',
        '--version',
        '2',
        '--layout',
        'saved',
      ]);

      cliMode = 'fail';
      const restFail = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/sessions/restore',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { workspace: 'w2' },
      });
      assert.equal(restFail.status, 502);

      // Verify audit log recorded backups.capture and sessions.restore
      const auditRes = await invokeHandler(h.handler, { url: '/agents/api/audit', headers: { cookie } });
      const { entries } = JSON.parse(auditRes.body);
      assert.ok(entries.some((e) => e.action === 'backups.capture' && e.ok === true));
      assert.ok(entries.some((e) => e.action === 'backups.capture' && e.ok === false));
      assert.ok(entries.some((e) => e.action === 'sessions.restore' && e.ok === true));
      assert.ok(entries.some((e) => e.action === 'sessions.restore' && e.ok === false));

      // 3. GET /agents/api/muse/messages
      const badAgent = await invokeHandler(h.handler, {
        method: 'GET',
        url: '/agents/api/muse/messages?agent=Bad_Agent',
        headers: { cookie },
      });
      assert.equal(badAgent.status, 400);

      const missingAgent = await invokeHandler(h.handler, {
        method: 'GET',
        url: '/agents/api/muse/messages',
        headers: { cookie },
      });
      assert.equal(missingAgent.status, 400);

      const badLimit = await invokeHandler(h.handler, {
        method: 'GET',
        url: '/agents/api/muse/messages?agent=engy&limit=99',
        headers: { cookie },
      });
      assert.equal(badLimit.status, 400);

      const okMsgs = await invokeHandler(h.handler, {
        method: 'GET',
        url: '/agents/api/muse/messages?agent=engy&limit=10&project=muse',
        headers: { cookie },
      });
      assert.equal(okMsgs.status, 200);
      const okMsgsBody = JSON.parse(okMsgs.body);
      assert.equal(okMsgsBody.ok, true);
      assert.equal(okMsgsBody.agent, 'engy');
      assert.equal(okMsgsBody.messages.length, 1);
      assert.deepEqual(okMsgsBody.messages[0], {
        id: 'm1',
        from: 'pio',
        to: 'engy',
        subject: 'Slide check',
        body: 'Please review',
        project: 'muse',
        threadId: 'th-1',
        createdAt: '2026-11-16T11:00:00Z',
        read: false,
      });
      assert.equal(
        relayGetRequests[0].url,
        'http://127.0.0.1:3016/api/v1/agent-messages?agent=engy&limit=10&project=muse'
      );

      relayGetMode = 'items-obj';
      const itemsMsgs = await invokeHandler(h.handler, {
        method: 'GET',
        url: '/agents/api/muse/messages?agent=engy',
        headers: { cookie },
      });
      assert.equal(itemsMsgs.status, 200);
      assert.equal(JSON.parse(itemsMsgs.body).messages[0].id, 'm2');
      assert.equal(JSON.parse(itemsMsgs.body).messages[0].read, true);

      relayGetMode = 'http-500';
      const err500Msgs = await invokeHandler(h.handler, {
        method: 'GET',
        url: '/agents/api/muse/messages?agent=engy',
        headers: { cookie },
      });
      assert.equal(err500Msgs.status, 502);

      relayGetMode = 'network-error';
      const netErrMsgs = await invokeHandler(h.handler, {
        method: 'GET',
        url: '/agents/api/muse/messages?agent=engy',
        headers: { cookie },
      });
      assert.equal(netErrMsgs.status, 502);
    } finally {
      h.cleanup();
    }
  });

  it('authenticates agent reporting with X-Roostr-Token and serves registry, log, and reap routes', async () => {
    const killed = [];
    const processTable = () => ([{ pid: 4321, command: 'node runner.js --id worker-1' }]);
    const h = createHarness({
      registryDeps: {
        processTable,
        killImpl: (pid, signal) => killed.push({ pid, signal }),
      },
    });
    try {
      const enrollToken = h.store.getEnrollToken();
      const opt = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/auth/register/options',
        headers: { 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { token: enrollToken },
      });
      const ver = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/auth/register/verify',
        headers: { 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { token: enrollToken, challengeId: JSON.parse(opt.body).challengeId, response: { id: 'cred-1' } },
      });
      const cookie = ver.headers['set-cookie'].split(';')[0];

      const rawToken = 'agent-token-abc-123';
      const hash = crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
      fs.writeFileSync(
        path.join(h.config.roostrStateDir, 'tokens.json'),
        JSON.stringify({ schema: 1, tokens: [{ label: 'test-agent', hash, createdAt: new Date().toISOString() }] })
      );

      const xff = { 'x-forwarded-for': '100.64.1.1' };

      // 401 without a token or passkey session.
      const unauthRegister = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/register',
        headers: xff,
        body: { id: 'worker-1' },
      });
      assert.equal(unauthRegister.status, 401);

      const unauthStatus = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/status',
        headers: xff,
        body: { id: 'worker-1', state: 'idle' },
      });
      assert.equal(unauthStatus.status, 401);

      // 200 with a valid X-Roostr-Token (no CSRF header required).
      const reg = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/register',
        headers: { 'x-roostr-token': rawToken, ...xff },
        body: {
          id: 'worker-1',
          owner: 'fernando',
          host: 'ovh',
          task: 'monitor',
          kind: 'opencode',
          pid: 4321,
          command: 'node runner.js --id worker-1',
          rssKb: 254000,
          state: 'working',
          mode: 'headless',
          logFile: 'logs/worker-1.log',
        },
      });
      assert.equal(reg.status, 200);
      const regWorker = JSON.parse(reg.body).worker;
      assert.equal(regWorker.id, 'worker-1');
      assert.equal(regWorker.source, 'reported');
      assert.equal(regWorker.mode, 'headless');

      const statusRes = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/status',
        headers: { 'x-roostr-token': rawToken, ...xff },
        body: { id: 'worker-1', state: 'idle', task: 'updated task' },
      });
      assert.equal(statusRes.status, 200);
      const statusWorker = JSON.parse(statusRes.body).worker;
      assert.equal(statusWorker.state, 'idle');
      assert.equal(statusWorker.task, 'updated task');
      assert.equal(statusWorker.pid, 4321);

      // 200 with only a passkey session cookie.
      const regCookie = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/register',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin, ...xff },
        body: { id: 'worker-2', owner: 'pio', mode: 'pane', state: 'working', pid: 7, command: 'pane worker' },
      });
      assert.equal(regCookie.status, 200);
      assert.equal(JSON.parse(regCookie.body).worker.id, 'worker-2');

      // Registry snapshot is passkey gated.
      const regUnauth = await invokeHandler(h.handler, { url: '/agents/api/registry', headers: xff });
      assert.equal(regUnauth.status, 401);

      const registry = await invokeHandler(h.handler, { url: '/agents/api/registry', headers: { cookie, ...xff } });
      assert.equal(registry.status, 200);
      const snapshot = JSON.parse(registry.body);
      assert.equal(snapshot.workers.length, 2);
      assert.ok(snapshot.hostMem && typeof snapshot.hostMem === 'object');
      assert.ok('physFreeKb' in snapshot.hostMem);
      assert.ok('swapUsedKb' in snapshot.hostMem);
      assert.ok(Array.isArray(snapshot.closedSessions));

      // Log tail (passkey gated, id validated).
      const logsDir = path.join(h.config.roostrStateDir, 'logs');
      fs.mkdirSync(logsDir, { recursive: true });
      fs.writeFileSync(path.join(logsDir, 'worker-1.log'), 'l1\nl2\nl3\nl4\n');
      const logRes = await invokeHandler(h.handler, {
        url: '/agents/api/registry/worker-1/log?lines=2',
        headers: { cookie, ...xff },
      });
      assert.equal(logRes.status, 200);
      assert.deepEqual(JSON.parse(logRes.body), { id: 'worker-1', text: 'l3\nl4' });

      const badLog = await invokeHandler(h.handler, {
        url: '/agents/api/registry/worker-1/log?lines=0',
        headers: { cookie, ...xff },
      });
      assert.equal(badLog.status, 400);

      // Reap rejects a PID/command mismatch against the registry row.
      const reapMismatch = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/registry/worker-1/reap',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin, ...xff },
        body: { pid: 9999, command: 'node runner.js --id worker-1' },
      });
      assert.equal(reapMismatch.status, 409);

      // Reap accepts a matching PID/command and SIGTERMs the live process.
      const reapOk = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/registry/worker-1/reap',
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin, ...xff },
        body: { pid: 4321, command: 'node runner.js --id worker-1' },
      });
      assert.equal(reapOk.status, 200);
      assert.equal(JSON.parse(reapOk.body).ok, true);
      assert.deepEqual(killed, [{ pid: 4321, signal: 'SIGTERM' }]);

      const closedLines = fs
        .readFileSync(path.join(h.config.roostrStateDir, 'closed-sessions.jsonl'), 'utf8')
        .trim()
        .split('\n');
      assert.equal(closedLines.length, 1);
      assert.equal(JSON.parse(closedLines[0]).id, 'worker-1');
      assert.equal(JSON.parse(closedLines[0]).reason, 'reaped');

      const afterReap = await invokeHandler(h.handler, { url: '/agents/api/registry', headers: { cookie, ...xff } });
      const reapedWorker = JSON.parse(afterReap.body).workers.find((w) => w.id === 'worker-1');
      assert.equal(reapedWorker.state, 'failed');

      const auditRes = await invokeHandler(h.handler, { url: '/agents/api/audit', headers: { cookie, ...xff } });
      const { entries } = JSON.parse(auditRes.body);
      assert.ok(entries.some((e) => e.action === 'registry.register' && e.ok === true));
      assert.ok(entries.some((e) => e.action === 'registry.status' && e.ok === true));
      assert.ok(entries.some((e) => e.action === 'registry.reap' && e.ok === true));
      assert.ok(entries.some((e) => e.action === 'registry.auth_denied' && e.ok === false));
    } finally {
      h.cleanup();
    }
  });

  it('files, decides, long-polls, and grills approvals with token vs passkey authority', async () => {
    const relayed = [];
    const grilled = [];
    const h = createHarness({
      approvalsDeps: {
        sendRelay: async (msg) => { relayed.push(msg); return { ok: true }; },
        pushUrl: '',
        grilldUrl: 'http://127.0.0.1:7433',
        grillToken: 'test-grill-token',
        fetchImpl: async (url, opts) => {
          grilled.push({ url, body: JSON.parse(opts.body), headers: opts.headers });
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({
              id: 'grill-1',
              spec_path: '/specs/cooked.md',
              coop_board_url: '/coop/grill-1',
            }),
          };
        },
      },
    });
    try {
      const enrollToken = h.store.getEnrollToken();
      const opt = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/auth/register/options',
        headers: { 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { token: enrollToken },
      });
      const ver = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/auth/register/verify',
        headers: { 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { token: enrollToken, challengeId: JSON.parse(opt.body).challengeId, response: { id: 'cred-1' } },
      });
      const cookie = ver.headers['set-cookie'].split(';')[0];

      const rawToken = 'hermita-approval-token';
      const hash = crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
      fs.writeFileSync(
        path.join(h.config.roostrStateDir, 'tokens.json'),
        JSON.stringify({ schema: 1, tokens: [{ label: 'hermita', hash, role: 'resident-operator', hostScope: 'ovh', createdAt: new Date().toISOString() }] })
      );
      const csrf = { 'x-roostr-csrf': '1', origin: h.config.origin };

      // List requires auth.
      const listUnauth = await invokeHandler(h.handler, { url: '/agents/api/approvals' });
      assert.equal(listUnauth.status, 401);

      // A token agent files a routine OVH approval.
      const createRoutine = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/approvals',
        headers: { 'x-roostr-token': rawToken },
        body: { agentId: 'worker-1', action: 'run tests', riskClass: 'routine', host: 'ovh', command: 'npm test', cwd: '/work' },
      });
      assert.equal(createRoutine.status, 200);
      const routine = JSON.parse(createRoutine.body).approval;
      assert.equal(routine.status, 'pending');
      assert.equal(routine.riskClass, 'routine');

      // A big-decision with a token is accepted but notifies Roman.
      const createBig = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/approvals',
        headers: { 'x-roostr-token': rawToken },
        body: { agentId: 'worker-2', action: 'publish release', riskClass: 'big-decision', host: 'ovh' },
      });
      assert.equal(createBig.status, 200);
      const big = JSON.parse(createBig.body).approval;
      assert.equal(relayed.length, 1);
      assert.equal(relayed[0].to, 'roman');

      // A token cannot decide a big-decision.
      const bigTokenDecide = await invokeHandler(h.handler, {
        method: 'POST',
        url: `/agents/api/approvals/${big.id}/decide`,
        headers: { 'x-roostr-token': rawToken },
        body: { decision: 'approved' },
      });
      assert.equal(bigTokenDecide.status, 403);
      assert.match(JSON.parse(bigTokenDecide.body).error, /passkey/);

      // A passkey session approves the big-decision.
      const bigPasskey = await invokeHandler(h.handler, {
        method: 'POST',
        url: `/agents/api/approvals/${big.id}/decide`,
        headers: { cookie, ...csrf },
        body: { decision: 'approved', note: 'ship it' },
      });
      assert.equal(bigPasskey.status, 200);
      assert.equal(JSON.parse(bigPasskey.body).approval.status, 'approved');

      // Routine OVH token approval is allowed.
      const routineTokenDecide = await invokeHandler(h.handler, {
        method: 'POST',
        url: `/agents/api/approvals/${routine.id}/decide`,
        headers: { 'x-roostr-token': rawToken },
        body: { decision: 'approved' },
      });
      assert.equal(routineTokenDecide.status, 200);
      assert.equal(JSON.parse(routineTokenDecide.body).approval.decidedBy, 'hermita');

      // Mac routine rejects a token.
      const macCreate = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/approvals',
        headers: { 'x-roostr-token': rawToken },
        body: { agentId: 'worker-3', action: 'mac thing', riskClass: 'routine', host: 'mac' },
      });
      const mac = JSON.parse(macCreate.body).approval;
      const macDecide = await invokeHandler(h.handler, {
        method: 'POST',
        url: `/agents/api/approvals/${mac.id}/decide`,
        headers: { 'x-roostr-token': rawToken },
        body: { decision: 'approved' },
      });
      assert.equal(macDecide.status, 403);

      // Long-poll returns immediately when the passkey decides.
      const waitCreate = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/approvals',
        headers: { cookie, ...csrf },
        body: { agentId: 'worker-4', action: 'wait for me', riskClass: 'routine', host: 'ovh' },
      });
      const waitId = JSON.parse(waitCreate.body).approval.id;
      const waitP = invokeHandler(h.handler, {
        url: `/agents/api/approvals/${waitId}/wait?timeout=2`,
        headers: { cookie },
      });
      const decider = new Promise((r) => setTimeout(r, 20)).then(() => invokeHandler(h.handler, {
        method: 'POST',
        url: `/agents/api/approvals/${waitId}/decide`,
        headers: { cookie, ...csrf },
        body: { decision: 'denied', note: 'not now' },
      }));
      const [waitRes] = await Promise.all([waitP, decider]);
      assert.equal(waitRes.status, 200);
      assert.equal(JSON.parse(waitRes.body).approval.status, 'denied');

      // Grill escalation opens a Chicken-Grill session and stores its id.
      const grillCreate = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/approvals',
        headers: { cookie, ...csrf },
        body: { agentId: 'worker-5', action: 'sensitive change', riskClass: 'big-decision', host: 'ovh' },
      });
      const grillId = JSON.parse(grillCreate.body).approval.id;
      const grillRes = await invokeHandler(h.handler, {
        method: 'POST',
        url: `/agents/api/approvals/${grillId}/grill`,
        headers: { cookie, ...csrf },
        body: {},
      });
      assert.equal(grillRes.status, 200);
      const grillBody = JSON.parse(grillRes.body);
      assert.equal(grillBody.grillSessionId, 'grill-1');
      assert.equal(grillBody.grillUrl, 'http://127.0.0.1:7433/?session=grill-1');
      assert.equal(grillBody.approval.grillSessionId, 'grill-1');
      assert.equal(grillBody.approval.grillSpecPath, '/specs/cooked.md');
      assert.equal(grilled.length, 1);
      assert.equal(grilled[0].headers.Authorization, 'Bearer test-grill-token');
      assert.equal(grilled[0].body.title, 'Approval: sensitive change');
      assert.equal(grilled[0].body.decision_list[0].decision_id, 'approve');

      // Grill requires a passkey session (token callers hit the CSRF gate).
      const grillNoSession = await invokeHandler(h.handler, {
        method: 'POST',
        url: `/agents/api/approvals/${grillId}/grill`,
        headers: { 'x-roostr-token': rawToken },
        body: {},
      });
      assert.equal(grillNoSession.status, 403);

      // The list endpoint returns sorted approvals plus the decision log.
      const list = await invokeHandler(h.handler, { url: '/agents/api/approvals?status=all', headers: { cookie } });
      assert.equal(list.status, 200);
      const listed = JSON.parse(list.body);
      assert.ok(listed.approvals.length >= 5);
      assert.ok(listed.decisions.some((d) => d.id === big.id));
      const ranks = listed.approvals.map((a) => (a.riskClass === 'big-decision' ? 0 : 1));
      assert.deepEqual(ranks.slice().sort((x, y) => x - y), ranks);
    } finally {
      h.cleanup();
    }
  });

  it('imports a skill and verifies it only with a fresh passkey step-up', async () => {
    const h = createHarness();
    try {
      const token = h.store.getEnrollToken();
      const opt = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/auth/register/options',
        headers: { 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { token },
      });
      const ver = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/auth/register/verify',
        headers: { 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { token, challengeId: JSON.parse(opt.body).challengeId, response: { id: 'cred-skill' } },
      });
      const cookie = ver.headers['set-cookie'].split(';')[0];
      const headers = { cookie, 'x-roostr-csrf': '1', origin: h.config.origin };

      const source = path.join(h.tmpBase, 'skill-src', 'web-skill');
      fs.mkdirSync(source, { recursive: true });
      fs.writeFileSync(path.join(source, 'SKILL.md'), '---\nname: web-skill\ndescription: Web test.\n---\n\nBody.\n');

      const imported = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/skills/import',
        headers,
        body: { path: source },
      });
      assert.equal(imported.status, 200);
      const hash = JSON.parse(imported.body).hash;

      const noStep = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/skills/verify',
        headers,
        body: { items: [{ name: 'web-skill', hash }] },
      });
      assert.equal(noStep.status, 403);

      const stepOpt = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/skills/step-up/options',
        headers,
        body: {},
      });
      assert.equal(stepOpt.status, 200);
      const stepVer = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/skills/step-up/verify',
        headers,
        body: { challengeId: JSON.parse(stepOpt.body).challengeId, response: { id: 'cred-skill' } },
      });
      assert.equal(stepVer.status, 200);
      const stepUpToken = JSON.parse(stepVer.body).stepUpToken;

      const verified = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/skills/verify',
        headers,
        body: { items: [{ name: 'web-skill', hash }], stepUpToken },
      });
      assert.equal(verified.status, 200);
      const verifiedBody = JSON.parse(verified.body);
      assert.ok(verifiedBody.actor, 'the verifying actor is returned');
      assert.deepEqual(verifiedBody.hashes, [hash], 'the verified hashes are returned');

      const auditRes = await invokeHandler(h.handler, { url: '/agents/api/audit', headers: { cookie } });
      const { entries } = JSON.parse(auditRes.body);
      const verifyEntry = entries.find((e) => e.action === 'skills.verify' && e.ok === true);
      assert.ok(verifyEntry, 'a successful verify is audited');
      assert.match(verifyEntry.summary, /actor=/);
      assert.ok(verifyEntry.summary.includes(hash), 'the hash is in the audit summary');

      // A bare X-Roostr-Token call is refused with 403 even though it never
      // reached a step-up: verify is a human action.
      const rawToken = 'skills-token-123';
      const tokenHash = crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
      fs.writeFileSync(
        path.join(h.config.roostrStateDir, 'tokens.json'),
        JSON.stringify({ schema: 1, tokens: [{ label: 'skills-agent', hash: tokenHash }] })
      );
      const tokenOnly = await invokeHandler(h.handler, {
        method: 'POST',
        url: '/agents/api/skills/verify',
        headers: { 'x-roostr-token': rawToken },
        body: { items: [{ name: 'web-skill', hash }], stepUpToken },
      });
      assert.equal(tokenOnly.status, 403);
      assert.match(JSON.parse(tokenOnly.body).error, /passkey/);

      const list = await invokeHandler(h.handler, { url: '/agents/api/skills', headers: { cookie } });
      const rows = JSON.parse(list.body).skills;
      const row = rows.find((s) => s.name === 'web-skill');
      assert.equal(row.state, 'verified');
    } finally {
      h.cleanup();
    }
  });
});

describe('plan approval from the dashboard (ru-plan-approval)', () => {
  const approvals = require('../../src/approvals');
  const tasks = require('../../src/tasks');

  async function enrolledSession(h) {
    const enrollToken = h.store.getEnrollToken();
    const opt = await invokeHandler(h.handler, {
      method: 'POST',
      url: '/agents/api/auth/register/options',
      headers: { 'x-roostr-csrf': '1', origin: h.config.origin },
      body: { token: enrollToken },
    });
    const ver = await invokeHandler(h.handler, {
      method: 'POST',
      url: '/agents/api/auth/register/verify',
      headers: { 'x-roostr-csrf': '1', origin: h.config.origin },
      body: { token: enrollToken, challengeId: JSON.parse(opt.body).challengeId, response: { id: 'cred-1' } },
    });
    return ver.headers['set-cookie'].split(';')[0];
  }

  function planRepo() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-dash-plan-'));
    fs.mkdirSync(path.join(dir, 'docs', 'orchestration', 'tasks'), { recursive: true });
    const file = path.join(dir, 'docs', 'orchestration', 'tasks.json');
    const raw = {
      version: 1,
      plan: 'dash plan',
      tasks: [{
        id: 'a', title: '<img src=x onerror=alert(1)>', kind: 'docs', tool: 'claude', effort: 'low',
        brief: 'docs/orchestration/tasks/a.md', report: 'docs/orchestration/reports/a.md', owns: ['docs/a.md'], status: 'pending',
      }],
    };
    fs.writeFileSync(file, JSON.stringify(raw, null, 2));
    fs.writeFileSync(path.join(dir, 'docs', 'orchestration', 'tasks', 'a.md'), '# A\n');
    return { dir, file, raw };
  }

  function fileRequest(h, repo) {
    return approvals.createPlanApproval({
      agentId: 'lead', action: 'Approve plan: dash plan (1 task)', cwd: repo.dir,
      context: {
        kind: 'plan', tasksFile: repo.file, planHash: tasks.planHash(repo.raw, { root: repo.dir }),
        plan: 'dash plan', tasks: tasks.planSummary(repo.raw, repo.file),
      },
    }, { dir: h.config.roostrStateDir, notifyConfig: null }).approval;
  }

  it('lists a plan card, refuses token deciders, and writes the block on a passkey approval', async () => {
    const h = createHarness({ approvalsDeps: { sendRelay: async () => ({ ok: true }), pushUrl: '' } });
    const repo = planRepo();
    try {
      const cookie = await enrolledSession(h);
      const csrf = { 'x-roostr-csrf': '1', origin: h.config.origin };
      const rawToken = 'resident-plan-token';
      const hash = crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
      fs.writeFileSync(
        path.join(h.config.roostrStateDir, 'tokens.json'),
        JSON.stringify({ schema: 1, tokens: [{ label: 'hermita', hash, role: 'resident-operator', hostScope: 'ovh', createdAt: new Date().toISOString() }] })
      );
      const item = fileRequest(h, repo);
      const before = fs.readFileSync(repo.file, 'utf8');

      const list = await invokeHandler(h.handler, { url: '/agents/api/approvals?status=all', headers: { cookie } });
      const row = JSON.parse(list.body).approvals.find((a) => a.id === item.id);
      assert.equal(row.context.kind, 'plan');
      assert.deepEqual(row.planCheck, { ok: true, reason: null });
      assert.deepEqual(row.context.tasks[0].owns, ['docs/a.md']);

      // A token, even one that names itself a passkey session in the body.
      const byToken = await invokeHandler(h.handler, {
        method: 'POST',
        url: `/agents/api/approvals/${item.id}/decide`,
        headers: { 'x-roostr-token': rawToken },
        body: { decision: 'approved', actorAuth: 'passkey-session', authType: 'passkey' },
      });
      assert.equal(byToken.status, 403);
      assert.equal(fs.readFileSync(repo.file, 'utf8'), before);

      const ok = await invokeHandler(h.handler, {
        method: 'POST',
        url: `/agents/api/approvals/${item.id}/decide`,
        headers: { cookie, ...csrf },
        body: { decision: 'approved' },
      });
      assert.equal(ok.status, 200, ok.body);
      assert.equal(JSON.parse(ok.body).approval.planApply.applied, true);
      const written = JSON.parse(fs.readFileSync(repo.file, 'utf8'));
      assert.equal(written.approval.covers, 'briefs');
      assert.equal(tasks.approvalStatus(written, { file: repo.file }).ok, true);
    } finally {
      h.cleanup();
      fs.rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it('flags a changed plan on the card and does not write it', async () => {
    const h = createHarness({ approvalsDeps: { sendRelay: async () => ({ ok: true }), pushUrl: '' } });
    const repo = planRepo();
    try {
      const cookie = await enrolledSession(h);
      const item = fileRequest(h, repo);
      fs.appendFileSync(path.join(repo.dir, 'docs', 'orchestration', 'tasks', 'a.md'), 'changed\n');
      const list = await invokeHandler(h.handler, { url: '/agents/api/approvals?status=all', headers: { cookie } });
      const row = JSON.parse(list.body).approvals.find((a) => a.id === item.id);
      assert.equal(row.planCheck.ok, false);
      const res = await invokeHandler(h.handler, {
        method: 'POST',
        url: `/agents/api/approvals/${item.id}/decide`,
        headers: { cookie, 'x-roostr-csrf': '1', origin: h.config.origin },
        body: { decision: 'approved' },
      });
      assert.equal(res.status, 200);
      assert.equal(JSON.parse(res.body).approval.planApply.applied, false);
      assert.equal(JSON.parse(fs.readFileSync(repo.file, 'utf8')).approval, undefined);
    } finally {
      h.cleanup();
      fs.rmSync(repo.dir, { recursive: true, force: true });
    }
  });

  it('builds the plan card from text nodes only, and stacks it at phone width', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'control', 'app.js'), 'utf8');
    const start = src.indexOf('function buildPlanApprovalSection');
    assert.ok(start > 0);
    const body = src.slice(start, src.indexOf('\n  }\n', start));
    assert.doesNotMatch(body, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
    assert.match(body, /textContent/);
    const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'control', 'style.css'), 'utf8');
    assert.match(css, /@media \(max-width: 640px\)[\s\S]*\.plan-table td::before/);
  });
});

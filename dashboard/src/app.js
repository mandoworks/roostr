'use strict';

const fs = require('fs');
const path = require('path');
const {
  validatePaneId,
  validateKeys,
  validatePrompt,
  validateLines,
  validatePaneLabel,
  validateAgentName,
  validateAgentKind,
  validateOptionalModel,
  validateOptionalEffort,
  validateOptionalSessionId,
  validateSplitDirection,
  validateMuseMessage,
  resolveStaticPath,
} = require('./validate');
const {
  COOKIE_NAME,
  signSession,
  verifySession,
  parseCookies,
  formatSessionCookie,
  formatClearSessionCookie,
} = require('./session');
const { HerdrError, resolveAgentTargetFromSnapshot } = require('./herdr');
const { createNamesStore } = require('./names');
const { getRecoverySnapshot, captureBackups, restoreWorkspace } = require('./sessions-bridge');
const { getMuseSnapshot, sendPioRelayMessage, fetchPioRelayMessages } = require('./muse');
const {
  authenticateToken,
  authenticateTokenInfo,
  registerWorker,
  updateWorkerStatus,
  getRegistrySnapshot,
  tailWorkerLog,
  reapWorkerProcess,
  recommend,
  spawnWorker,
} = require('./registry-bridge');
const { createApprovalsBridge } = require('./approvals-bridge');
const { createModelsBridge } = require('./models-bridge');
const { createActiveSessionsBridge } = require('./active-sessions-bridge');
const { createSkillsBridge } = require('./skills-bridge');
const { createWorkflowsBridge } = require('./workflows-bridge');

const MAX_JSON_BYTES = 64 * 1024;
// A cooked callback can carry the whole spec record, not just the path.
const MAX_CALLBACK_BYTES = 1024 * 1024;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
};

function getClientIp(req) {
  const remote = (req.socket && req.socket.remoteAddress) || 'unknown';
  const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if (isLoopback) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      const parts = xff.split(',').map((s) => s.trim()).filter(Boolean);
      if (parts.length > 0) {
        return parts[parts.length - 1];
      }
    }
  }
  return remote;
}

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
  );
}

function sendJson(res, statusCode, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.statusCode = statusCode;
  setSecurityHeaders(res);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  for (const [k, v] of Object.entries(extraHeaders)) {
    res.setHeader(k, v);
  }
  res.end(body);
}

function sendRawJson(res, statusCode, jsonString) {
  res.statusCode = statusCode;
  setSecurityHeaders(res);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(jsonString);
}

function sendText(res, statusCode, text) {
  res.statusCode = statusCode;
  setSecurityHeaders(res);
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(text);
}

function sendRedirect(res, location) {
  res.statusCode = 302;
  setSecurityHeaders(res);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Location', location);
  res.end();
}

function sendFile(res, filePath, isHead = false) {
  const ext = path.extname(filePath).toLowerCase();
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  const stat = fs.statSync(filePath);
  res.statusCode = 200;
  setSecurityHeaders(res);
  res.setHeader('Content-Type', mime);
  res.setHeader('Content-Length', String(stat.size));
  res.setHeader('Cache-Control', ext === '.html' ? 'private, no-cache' : 'private, max-age=300');
  if (isHead) {
    res.end();
    return;
  }
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    if (!res.headersSent) {
      sendText(res, 500, 'read error');
    } else {
      res.destroy();
    }
  });
  stream.pipe(res);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_JSON_BYTES) {
        settled = true;
        const err = new Error('request body too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        return resolve({});
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          const err = new Error('JSON body must be an object');
          err.statusCode = 400;
          return reject(err);
        }
        resolve(parsed);
      } catch {
        const err = new Error('invalid JSON body');
        err.statusCode = 400;
        reject(err);
      }
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

// The callback HMAC covers the exact bytes grilld signed, so this reader keeps
// the Buffer instead of trimming it like readJsonBody does.
function readRawBody(req, limit = MAX_JSON_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        const err = new Error('request body too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks));
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function safeNextPath(rawNext) {
  if (typeof rawNext !== 'string') return '/agents/control/';
  if (!rawNext.startsWith('/agents/') || rawNext.startsWith('//') || /[\r\n\\]/.test(rawNext)) {
    return '/agents/control/';
  }
  return rawNext;
}

function decodeSubpath(encoded) {
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
}

function createApp({ config, store, auth, herdr, rateLimiter, audit, names, fetch: fetchImpl, execFile: execFileImpl, registryDeps, approvalsDeps, modelsDeps }) {
  const authPublicDir = path.join(config.publicDir, 'auth');
  const controlPublicDir = path.join(config.publicDir, 'control');
  const namesPublicDir = path.join(config.publicDir, 'names');
  const namesStore = names || createNamesStore({
    namesPath: config.namesPath || path.join(config.staticDir, 'names.json'),
    staticDir: config.staticDir,
    statusPath: config.statusPath || '',
  });

  const approvalsBridge = createApprovalsBridge({
    roostrStateDir: config.roostrStateDir,
    grilldUrl: config.grilldUrl,
    publicOrigin: config.origin,
    pushUrl: config.pushUrl,
    piorelayBase: config.piorelayBase,
    fetchImpl,
    ...(approvalsDeps || {}),
  });

  const modelsBridge = createModelsBridge(modelsDeps);

  const activeSessionsBridge = createActiveSessionsBridge({
    roostrStateDir: config.roostrStateDir,
    now: config.now,
  });

  const skillsBridge = createSkillsBridge({
    roostrStateDir: config.roostrStateDir,
    execFile: execFileImpl,
  });

  const workflowsBridge = createWorkflowsBridge({
    roostrStateDir: config.roostrStateDir,
    execFile: execFileImpl,
    allowedRoots: config.allowedRoots,
    launchFn: config.workflowLaunchFn,
  });

  function getSession(req) {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[config.cookieName || COOKIE_NAME];
    if (!token) return null;
    return verifySession(token, store.getSessionSecret());
  }

  function issueSessionHeader(credential) {
    const token = signSession(
      {
        sub: 'pio',
        credId: credential.id,
        label: credential.label || 'Passkey',
      },
      store.getSessionSecret(),
      { ttlMs: config.sessionTtlMs }
    );
    return formatSessionCookie(token, Math.floor(config.sessionTtlMs / 1000), config.cookieName);
  }

  async function handleRequest(req, res) {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      return sendText(res, 400, 'bad request');
    }

    const pathname = url.pathname;
    if (pathname !== '/agents' && !pathname.startsWith('/agents/')) {
      return sendText(res, 404, 'not found');
    }

    const method = (req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
      res.setHeader('Allow', 'GET, HEAD, POST');
      return sendText(res, 405, 'method not allowed');
    }

    const isHead = method === 'HEAD';
    const isApi = pathname.startsWith('/agents/api/');
    const clientIp = getClientIp(req);

    if (isApi) {
      const rl = rateLimiter.check(clientIp);
      if (!rl.allowed) {
        return sendJson(
          res,
          429,
          { error: 'rate limit exceeded' },
          { 'Retry-After': String(rl.retryAfterSec) }
        );
      }
    }

    // Agent reporting bridge. Authenticates with X-Roostr-Token OR a passkey
    // session cookie, and deliberately does not require the CSRF header so a
    // standalone (headless) agent can register and report status.
    if (method === 'POST' && (pathname === '/agents/api/register' || pathname === '/agents/api/status')) {
      const tokenOk = authenticateToken(req, config.roostrStateDir);
      if (!tokenOk && !getSession(req)) {
        audit.log({ ip: clientIp, action: 'registry.auth_denied', summary: pathname, ok: false });
        return sendJson(res, 401, { error: 'unauthorized' });
      }
      let bridgeBody;
      try {
        bridgeBody = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
      const via = tokenOk ? 'token' : 'passkey';
      if (!tokenOk && (req.headers['x-roostr-csrf'] !== '1' || req.headers['origin'] !== config.origin)) {
        return sendJson(res, 403, { error: 'forbidden' });
      }
      if (pathname === '/agents/api/register') {
        const result = registerWorker(config.roostrStateDir, bridgeBody);
        if (!result.ok) {
          audit.log({
            ip: clientIp,
            action: 'registry.register',
            summary: `via=${via} err=${result.error}`,
            ok: false,
          });
          return sendJson(res, result.status || 400, { error: result.error });
        }
        audit.log({
          ip: clientIp,
          action: 'registry.register',
          summary: `id=${result.worker.id} via=${via}`,
          ok: true,
        });
        return sendJson(res, 200, { ok: true, worker: result.worker });
      }
      const result = updateWorkerStatus(config.roostrStateDir, bridgeBody);
      if (!result.ok) {
        audit.log({
          ip: clientIp,
          action: 'registry.status',
          summary: `via=${via} err=${result.error}`,
          ok: false,
        });
        return sendJson(res, result.status || 400, { error: result.error });
      }
      audit.log({
        ip: clientIp,
        action: 'registry.status',
        summary: `id=${result.worker.id} state=${result.worker.state} via=${via}`,
        ok: true,
      });
      return sendJson(res, 200, { ok: true, worker: result.worker });
    }

    // Web approvals. Creation may authenticate with X-Roostr-Token OR a passkey
    // session (a headless agent files its own approval). A passkey caller must
    // still carry the CSRF header, so browser-driven create/decide stays safe.
    if (method === 'POST' && (pathname === '/agents/api/approvals' || /^\/agents\/api\/approvals\/[^/]+\/decide$/.test(pathname))) {
      const decideMatch = /^\/agents\/api\/approvals\/([^/]+)\/decide$/.exec(pathname);
      const tokenInfo = authenticateTokenInfo(req, config.roostrStateDir);
      const tokenOk = tokenInfo !== null;
      const session = getSession(req);
      if (!tokenOk && !session) {
        audit.log({ ip: clientIp, action: 'approvals.auth_denied', summary: pathname, ok: false });
        return sendJson(res, 401, { error: 'unauthorized' });
      }
      const authType = tokenOk ? 'token' : 'passkey';
      if (authType === 'passkey') {
        if (req.headers['x-roostr-csrf'] !== '1' || req.headers['origin'] !== config.origin) {
          return sendJson(res, 403, { error: 'forbidden' });
        }
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }

      if (!decideMatch) {
        try {
          const created = await approvalsBridge.create(body, {
            via: authType,
            actor: authType === 'passkey' ? (session.label || session.sub) : (body.owner || body.agentId || 'hermita'),
          });
          audit.log({
            ip: clientIp,
            action: 'approvals.create',
            summary: `id=${created.approval.id} risk=${created.approval.riskClass} via=${authType}`,
            ok: true,
          });
          return sendJson(res, 200, { ok: true, approval: created.approval });
        } catch (err) {
          audit.log({ ip: clientIp, action: 'approvals.create', summary: `via=${authType} err=${err.message}`, ok: false });
          return sendJson(res, err.statusCode || 400, { error: err.message });
        }
      }

      const rawId = decodeSubpath(decideMatch[1]);
      if (rawId === null) {
        return sendJson(res, 400, { error: 'invalid approval id' });
      }
      const actor = authType === 'passkey'
        ? (session.label || session.sub)
        : (tokenInfo.label || body.actor || 'token');
      const actorRole = authType === 'passkey' ? 'operator' : tokenInfo.role;
      const tokenHostScope = authType === 'passkey' ? null : tokenInfo.hostScope;
      try {
        const decided = approvalsBridge.decide(rawId, {
          decision: body.decision,
          actor,
          authType,
          actorRole,
          actorHostScope: tokenHostScope || body.actorHostScope || body.hostScope,
          actorAuth: authType === 'passkey' ? 'passkey-session' : 'token',
          note: body.note,
          grillSpecPath: body.grillSpecPath,
        });
        // A plan request reports whether its block reached the tasks file.
        const planApply = decided.approval && decided.approval.planApply;
        audit.log({
          ip: clientIp,
          action: 'approvals.decide',
          summary: `id=${rawId} decision=${body.decision} via=${authType}${planApply ? ` plan=${planApply.applied ? 'written' : 'not-written'}` : ''}`,
          ok: true,
        });
        return sendJson(res, 200, { ok: true, approval: decided.approval });
      } catch (err) {
        audit.log({ ip: clientIp, action: 'approvals.decide', summary: `id=${rawId} via=${authType} err=${err.message}`, ok: false });
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
    }

    // Chicken-Grill completion callback. grilld posts from loopback with no
    // session cookie, so the HMAC signature over the raw body is the auth.
    const callbackMatch = method === 'POST'
      && /^\/agents\/api\/approvals\/([^/]+)\/grill-callback$/.exec(pathname);
    if (callbackMatch) {
      const rawCallbackId = decodeSubpath(callbackMatch[1]);
      if (rawCallbackId === null) {
        return sendJson(res, 400, { error: 'invalid approval id' });
      }
      let rawBody;
      try {
        rawBody = await readRawBody(req, MAX_CALLBACK_BYTES);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
      const rawText = rawBody.toString('utf8').trim();
      let callbackBody = {};
      if (rawText) {
        try {
          callbackBody = JSON.parse(rawText);
        } catch {
          return sendJson(res, 400, { error: 'invalid JSON body' });
        }
        if (!callbackBody || typeof callbackBody !== 'object' || Array.isArray(callbackBody)) {
          return sendJson(res, 400, { error: 'JSON body must be an object' });
        }
      }
      try {
        const callback = approvalsBridge.grillCallback(rawCallbackId, {
          rawBody,
          signature: req.headers['x-grill-signature'],
          sessionHeader: req.headers['x-grill-session'],
          payload: callbackBody,
        });
        audit.log({
          ip: clientIp,
          action: 'approvals.grill_callback',
          summary: `id=${rawCallbackId} status=${callback.status || '-'}`,
          ok: true,
        });
        return sendJson(res, 200, { ok: true, approval: callback.approval });
      } catch (err) {
        audit.log({
          ip: clientIp,
          action: 'approvals.grill_callback',
          summary: `id=${rawCallbackId} err=${err.message}`,
          ok: false,
        });
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
    }

    // Spawn a detached headless worker. A passkey (browser) caller must carry
    // the CSRF header; an orchestrator token caller is not required to. The
    // empirical recommendation itself is a read-only GET behind the session.
    if (method === 'POST' && pathname === '/agents/api/spawn') {
      const tokenOk = authenticateToken(req, config.roostrStateDir);
      const session = getSession(req);
      if (!tokenOk && !session) {
        audit.log({ ip: clientIp, action: 'spawn.auth_denied', summary: pathname, ok: false });
        return sendJson(res, 401, { error: 'unauthorized' });
      }
      const via = tokenOk ? 'token' : 'passkey';
      if (!tokenOk) {
        if (req.headers['x-roostr-csrf'] !== '1' || req.headers['origin'] !== config.origin) {
          return sendJson(res, 403, { error: 'forbidden' });
        }
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
      const spawnRes = await spawnWorker(config.roostrStateDir, body, registryDeps);
      if (!spawnRes.ok) {
        audit.log({
          ip: clientIp,
          action: 'spawn.create',
          summary: `via=${via} err=${spawnRes.error}`,
          ok: false,
        });
        return sendJson(res, spawnRes.status || 400, {
          error: spawnRes.error,
          ...(spawnRes.fallback ? { fallback: spawnRes.fallback } : {}),
        });
      }
      audit.log({
        ip: clientIp,
        action: 'spawn.create',
        summary: `id=${spawnRes.worker.id} tool=${spawnRes.worker.kind || '-'} host=${spawnRes.worker.host || '-'} via=${via}`,
        ok: true,
      });
      return sendJson(res, 200, { ok: true, worker: spawnRes.worker });
    }

    // Skill verification is a human act. A bare X-Roostr-Token call is refused
    // even though other skills routes can be read with one.
    if (method === 'POST' && pathname === '/agents/api/skills/verify'
      && !getSession(req) && authenticateToken(req, config.roostrStateDir)) {
      audit.log({ ip: clientIp, action: 'skills.verify', summary: 'via=token err=passkey session required', ok: false });
      return sendJson(res, 403, { error: 'passkey session required for skill verification' });
    }

    if (method === 'POST') {
      if (req.headers['x-roostr-csrf'] !== '1' || req.headers['origin'] !== config.origin) {
        return sendJson(res, 403, { error: 'forbidden' });
      }
    }

    const enrolled = auth.hasCredentials();

    // Static assets for auth UI (CSS/JS only, never HTML pages).
    if ((method === 'GET' || isHead) && (pathname === '/agents/auth/auth.css' || pathname === '/agents/auth/auth.js')) {
      const file = resolveStaticPath(authPublicDir, pathname.slice('/agents/auth/'.length));
      if (!file) return sendText(res, 404, 'not found');
      return sendFile(res, file, isHead);
    }

    // Bootstrap / Registration endpoints
    if (pathname === '/agents/auth/setup' && (method === 'GET' || isHead)) {
      const token = url.searchParams.get('token') || '';
      const gate = auth.canRegister(token);
      if (!gate.ok) {
        return sendText(res, gate.status, gate.error);
      }
      const file = resolveStaticPath(authPublicDir, 'setup.html');
      if (!file) return sendText(res, 404, 'setup page missing');
      return sendFile(res, file, isHead);
    }

    if (pathname === '/agents/api/auth/register/options' && method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
      const result = await auth.beginRegistration(body.token || '', body.label);
      if (!result.ok) {
        audit.log({ ip: clientIp, action: 'auth.enroll_denied', summary: result.error, ok: false });
        return sendJson(res, result.status, { error: result.error });
      }
      return sendJson(res, 200, { challengeId: result.challengeId, options: result.options });
    }

    if (pathname === '/agents/api/auth/register/verify' && method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
      const result = await auth.finishRegistration(
        body.token || '',
        body.challengeId,
        body.response,
        body.label
      );
      if (!result.ok) {
        audit.log({ ip: clientIp, action: 'auth.enroll_failed', summary: result.error, ok: false });
        return sendJson(res, result.status, { error: result.error });
      }
      audit.log({
        ip: clientIp,
        action: 'auth.enroll',
        summary: `label=${result.credential.label}`,
        ok: true,
      });
      res.setHeader('Set-Cookie', issueSessionHeader(result.credential));
      return sendJson(res, 200, { ok: true, redirect: '/agents/control/' });
    }

    // If no credentials exist yet, no other page or endpoint is reachable.
    if (!enrolled) {
      if (isApi) {
        return sendJson(res, 403, { error: 'enrollment required' });
      }
      return sendText(res, 403, 'Enrollment required. Open /agents/auth/setup?token=...');
    }

    // Login & Logout routes (when enrolled)
    if (pathname === '/agents/auth/login' && (method === 'GET' || isHead)) {
      const existing = getSession(req);
      if (existing) {
        return sendRedirect(res, safeNextPath(url.searchParams.get('next')));
      }
      const file = resolveStaticPath(authPublicDir, 'login.html');
      if (!file) return sendText(res, 404, 'login page missing');
      return sendFile(res, file, isHead);
    }

    if (pathname === '/agents/api/auth/login/options' && method === 'POST') {
      const result = await auth.beginLogin();
      if (!result.ok) {
        return sendJson(res, result.status, { error: result.error });
      }
      return sendJson(res, 200, { challengeId: result.challengeId, options: result.options });
    }

    if (pathname === '/agents/api/auth/login/verify' && method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
      const result = await auth.finishLogin(body.challengeId, body.response);
      if (!result.ok) {
        audit.log({ ip: clientIp, action: 'auth.login_failed', summary: result.error, ok: false });
        return sendJson(res, result.status, { error: result.error });
      }
      audit.log({
        ip: clientIp,
        action: 'auth.login',
        summary: `label=${result.credential.label}`,
        ok: true,
      });
      res.setHeader('Set-Cookie', issueSessionHeader(result.credential));
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/agents/api/auth/logout' && method === 'POST') {
      const session = getSession(req);
      if (session) {
        audit.log({ ip: clientIp, action: 'auth.logout', summary: `sub=${session.sub}`, ok: true });
      }
      res.setHeader('Set-Cookie', formatClearSessionCookie(config.cookieName));
      return sendJson(res, 200, { ok: true });
    }

    // All remaining routes require a valid session cookie, except the agent
    // long-poll and the read-only recommendation that a headless worker needs.
    const session = getSession(req);
    const tokenRequest = !session && authenticateToken(req, config.roostrStateDir);
    // Skill verification is a human act. A bare X-Roostr-Token call is refused
    // even though other skills routes can be read with one.
    if (tokenRequest && method === 'POST' && pathname === '/agents/api/skills/verify') {
      audit.log({ ip: clientIp, action: 'skills.verify', summary: 'via=token err=passkey session required', ok: false });
      return sendJson(res, 403, { error: 'passkey session required for skill verification' });
    }
    const tokenRoute = tokenRequest
      && ((method === 'GET' && /^\/agents\/api\/approvals\/[^/]+\/wait$/.test(pathname))
        || (method === 'GET' && pathname === '/agents/api/recommend'));
    if (!session && !tokenRoute) {
      if (isApi) {
        return sendJson(res, 401, { error: 'unauthorized' });
      }
      const next = encodeURIComponent(safeNextPath(pathname + url.search));
      return sendRedirect(res, `/agents/auth/login?next=${next}`);
    }

    // Authenticated API routes
    if (pathname === '/agents/api/auth/me' && method === 'GET') {
      return sendJson(res, 200, {
        authenticated: true,
        user: session.sub,
        label: session.label,
        credId: session.credId,
        expiresAt: new Date(session.exp).toISOString(),
      });
    }

    // Fresh passkey step-up, used before a skill verify or bulk verify. It is a
    // separate challenge and token, so a stolen session alone cannot bless a
    // swapped skill file.
    if (pathname === '/agents/api/skills/step-up/options' && method === 'POST') {
      const started = await auth.beginLogin();
      if (!started.ok) return sendJson(res, started.status, { error: started.error });
      return sendJson(res, 200, { challengeId: started.challengeId, options: started.options });
    }

    if (pathname === '/agents/api/skills/step-up/verify' && method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
      const result = await auth.finishLogin(body.challengeId, body.response);
      if (!result.ok) {
        audit.log({ ip: clientIp, action: 'skills.step_up', summary: `err=${result.error}`, ok: false });
        return sendJson(res, result.status, { error: result.error });
      }
      const token = signSession(
        { sub: 'pio', credId: result.credential.id, label: result.credential.label || 'Passkey' },
        store.getSessionSecret(),
        { ttlMs: 120000, extra: { stepUp: true } }
      );
      audit.log({ ip: clientIp, action: 'skills.step_up', summary: `label=${result.credential.label}`, ok: true });
      return sendJson(res, 200, { ok: true, stepUpToken: token });
    }

    // Allowlist suggestions from the approval decision history. Accept writes an
    // exact policy rule; ignore hides the match until it is cleared.
    if (pathname === '/agents/api/approvals/suggestions/accept' && method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
      try {
        const accepted = approvalsBridge.acceptSuggestion(body.match, {
          actor: session.label || session.sub,
        });
        audit.log({
          ip: clientIp,
          action: 'approvals.suggestion_accept',
          summary: `match=${body.match} rule=${accepted.rule.id}`,
          ok: true,
        });
        return sendJson(res, 200, { ok: true, rule: accepted.rule });
      } catch (err) {
        audit.log({ ip: clientIp, action: 'approvals.suggestion_accept', summary: `match=${body.match} err=${err.message}`, ok: false });
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
    }

    if (pathname === '/agents/api/approvals/suggestions/ignore' && method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
      try {
        const ignored = approvalsBridge.ignoreSuggestion(body.match);
        audit.log({
          ip: clientIp,
          action: 'approvals.suggestion_ignore',
          summary: `match=${ignored.match}`,
          ok: true,
        });
        return sendJson(res, 200, { ok: true, match: ignored.match });
      } catch (err) {
        audit.log({ ip: clientIp, action: 'approvals.suggestion_ignore', summary: `match=${body.match} err=${err.message}`, ok: false });
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
    }

    if (pathname === '/agents/api/state' && method === 'GET') {
      try {
        const raw = await herdr.snapshotRaw();
        return sendRawJson(res, 200, raw);
      } catch (err) {
        return sendJson(res, err instanceof HerdrError ? 502 : 500, { error: err.message });
      }
    }

    if (pathname === '/agents/api/audit' && method === 'GET') {
      return sendJson(res, 200, { entries: audit.readRecent(20) });
    }

    if (pathname === '/agents/api/sessions' && method === 'GET') {
      return sendJson(res, 200, getRecoverySnapshot({
        roostrStateDir: config.roostrStateDir,
        roostrRepoDir: config.roostrRepoDir,
      }));
    }

    if (pathname === '/agents/api/registry' && method === 'GET') {
      return sendJson(res, 200, getRegistrySnapshot(config.roostrStateDir));
    }

    // Failsafe view: registry rows only, so it still answers with the board
    // down. Read-only, and the command strings are only copied in the browser.
    if (pathname === '/agents/api/active-sessions' && method === 'GET') {
      return sendJson(res, 200, activeSessionsBridge.list({
        limit: url.searchParams.get('limit'),
      }));
    }

    // Model routing evidence and pins. The session is already required here;
    // the generic POST guard above enforced CSRF and Origin for the writes.
    if (modelsBridge.matches(pathname)) {
      let body = null;
      if (method === 'POST') {
        try {
          body = await readJsonBody(req);
        } catch (err) {
          return sendJson(res, err.statusCode || 400, { error: err.message });
        }
      }
      const out = await modelsBridge.handle({ method, pathname, body, session });
      if (pathname === '/agents/api/models/pin' || pathname === '/agents/api/models/disable') {
        const ok = out.status === 200;
        audit.log({
          ip: clientIp,
          action: pathname.endsWith('/pin') ? 'models.pin' : 'models.disable',
          summary: ok
            ? `scope=${String((body && body.scope) || '-')} key=${String((body && body.key) || '-')} model=${String((body && body.model) || '-')}`
            : `err=${(out.body && out.body.error) || 'failed'}`,
          ok,
        });
      }
      return sendJson(res, out.status, out.body);
    }

    // Skill library and review queue. The session is already required here and
    // the generic POST guard enforced CSRF and Origin. Verify additionally
    // demands a live step-up token from a fresh passkey.
    if (pathname === skillsBridge.base || pathname.startsWith(`${skillsBridge.base}/`)) {
      let body = null;
      if (method === 'POST') {
        if (pathname === '/agents/api/skills/step-up/options' || pathname === '/agents/api/skills/step-up/verify') {
          // handled above
        } else {
          try {
            body = await readJsonBody(req);
          } catch (err) {
            return sendJson(res, err.statusCode || 400, { error: err.message });
          }
        }
      }
      if (body === null) body = {};
      let steppedUp = false;
      if (method === 'POST' && (pathname === '/agents/api/skills/verify'
        || pathname === '/agents/api/skills/trust'
        || pathname === '/agents/api/skills/attach')) {
        const claims = verifySession(body.stepUpToken, store.getSessionSecret());
        steppedUp = Boolean(claims && claims.stepUp === true && claims.credId === session.credId);
      }
      const out = await skillsBridge.handle({ method, pathname, body, session, steppedUp });
      const action = `skills.${pathname.slice(skillsBridge.base.length + 1) || 'list'}`;
      let summary = out.status === 200 ? `ok=${pathname}` : `err=${(out.body && out.body.error) || 'failed'}`;
      if (pathname === '/agents/api/skills/verify' && out.status === 200) {
        const actor = (out.body && out.body.actor) || (session && (session.label || session.sub)) || 'unknown';
        const hashes = Array.isArray(out.body && out.body.hashes) ? out.body.hashes : [];
        summary = `actor=${actor} hashes=${hashes.join(',') || '-'}`;
      }
      audit.log({ ip: clientIp, action, summary, ok: out.status === 200 });
      return sendJson(res, out.status, out.body);
    }

    if (pathname === workflowsBridge.catalogPath || pathname === `${workflowsBridge.catalogPath}/`
      || pathname === workflowsBridge.base || pathname.startsWith(`${workflowsBridge.base}/`)) {
      let body = null;
      if (method === 'POST') {
        try {
          body = await readJsonBody(req);
        } catch (err) {
          return sendJson(res, err.statusCode || 400, { error: err.message });
        }
      }
      if (body === null) body = {};
      let steppedUp = false;
      if (method === 'POST' && (pathname === '/agents/api/workflows/import'
        || pathname === '/agents/api/workflows/verify'
        || pathname === '/agents/api/workflows/trust'
        || pathname === '/agents/api/workflows/intake'
        || pathname === '/agents/api/workflows/launch')) {
        const claims = verifySession(body.stepUpToken, store.getSessionSecret());
        steppedUp = Boolean(claims && claims.stepUp === true && claims.credId === session.credId);
      }
      const skillsOut = pathname.startsWith(workflowsBridge.catalogPath)
        ? await skillsBridge.handle({ method: 'GET', pathname: skillsBridge.base, session, steppedUp: false })
        : null;
      const skillsList = skillsOut && skillsOut.body && Array.isArray(skillsOut.body.skills) ? skillsOut.body.skills : [];
      const out = await workflowsBridge.handle({ method, pathname, body, session, steppedUp, skillsList });
      const action = pathname.startsWith(workflowsBridge.catalogPath)
        ? 'catalog.list'
        : `workflows.${pathname.slice(workflowsBridge.base.length + 1) || 'list'}`;
      const summary = out.status === 200 ? `ok=${pathname}` : `err=${(out.body && out.body.error) || 'failed'}`;
      audit.log({ ip: clientIp, action, summary, ok: out.status === 200 });
      return sendJson(res, out.status, out.body);
    }

    if (pathname === '/agents/api/recommend' && method === 'GET') {
      const task = url.searchParams.get('task') || '';
      const kind = url.searchParams.get('kind') || null;
      const tool = url.searchParams.get('tool') || null;
      const recommendDeps = { ...(registryDeps && registryDeps.recommendDeps) };
      if (tool) recommendDeps.selectedTool = tool;
      const rec = recommend(task, kind, recommendDeps);
      if (!rec.ok) {
        audit.log({ ip: clientIp, action: 'spawn.recommend', summary: `err=${rec.error}`, ok: false });
        return sendJson(res, rec.status || 500, { error: rec.error });
      }
      return sendJson(res, 200, rec);
    }

    if (pathname === '/agents/api/approvals/suggestions' && method === 'GET') {
      return sendJson(res, 200, approvalsBridge.suggestions());
    }

    if (pathname === '/agents/api/approvals' && method === 'GET') {
      const status = url.searchParams.get('status') === 'pending' ? 'pending' : 'all';
      return sendJson(res, 200, approvalsBridge.list({ status }));
    }

    if (pathname.startsWith('/agents/api/approvals/')) {
      const rest = pathname.slice('/agents/api/approvals/'.length);
      const slash = rest.lastIndexOf('/');
      if (slash === -1) {
        return sendJson(res, 404, { error: 'not found' });
      }
      const rawId = decodeSubpath(rest.slice(0, slash));
      const action = rest.slice(slash + 1);
      if (rawId === null) {
        return sendJson(res, 400, { error: 'invalid approval id' });
      }

      if (action === 'wait' && method === 'GET') {
        const rawTimeout = url.searchParams.get('timeout');
        let timeoutSec = 60;
        if (rawTimeout !== null && rawTimeout !== '') {
          const parsed = Number(rawTimeout);
          if (!Number.isFinite(parsed) || parsed < 0 || parsed > 120) {
            return sendJson(res, 400, { error: 'timeout must be between 0 and 120 seconds' });
          }
          timeoutSec = parsed;
        }
        const approval = await approvalsBridge.wait(rawId, Math.max(1, timeoutSec * 1000));
        if (!approval) {
          return sendJson(res, 404, { error: 'approval not found' });
        }
        return sendJson(res, 200, { approval });
      }

      if (action === 'grill' && method === 'POST') {
        try {
          const grilled = await approvalsBridge.grill(rawId, {
            actor: session.label || session.sub,
          });
          audit.log({
            ip: clientIp,
            action: 'approvals.grill',
            summary: `id=${rawId} grillSession=${grilled.grillSessionId || '-'}`,
            ok: true,
          });
          return sendJson(res, 200, {
            ok: true,
            grillSessionId: grilled.grillSessionId,
            grillUrl: grilled.grillUrl,
            coopBoardUrl: grilled.coopBoardUrl,
            specPath: grilled.specPath,
            approval: grilled.approval,
          });
        } catch (err) {
          audit.log({ ip: clientIp, action: 'approvals.grill', summary: `id=${rawId} err=${err.message}`, ok: false });
          return sendJson(res, err.statusCode || 502, { error: err.message });
        }
      }

      return sendJson(res, 404, { error: 'not found' });
    }

    if (pathname.startsWith('/agents/api/registry/')) {
      const rest = pathname.slice('/agents/api/registry/'.length);
      const slash = rest.lastIndexOf('/');
      if (slash === -1) {
        return sendJson(res, 404, { error: 'not found' });
      }
      const rawId = decodeSubpath(rest.slice(0, slash));
      const action = rest.slice(slash + 1);
      if (rawId === null) {
        return sendJson(res, 400, { error: 'invalid worker id' });
      }

      if (action === 'log' && method === 'GET') {
        const lv = validateLines(url.searchParams.get('lines'));
        if (!lv.ok) {
          return sendJson(res, 400, { error: lv.error });
        }
        const logRes = tailWorkerLog(config.roostrStateDir, rawId, lv.value);
        if (!logRes.ok) {
          return sendJson(res, logRes.status || 400, { error: logRes.error });
        }
        return sendJson(res, 200, { id: logRes.id, text: logRes.text });
      }

      if (action === 'reap' && method === 'POST') {
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          return sendJson(res, err.statusCode || 400, { error: err.message });
        }
        const reapRes = reapWorkerProcess(
          config.roostrStateDir,
          rawId,
          { pid: body.pid, command: body.command },
          registryDeps
        );
        if (!reapRes.ok) {
          audit.log({
            ip: clientIp,
            action: 'registry.reap',
            summary: `id=${rawId} err=${reapRes.error}`,
            ok: false,
          });
          return sendJson(res, reapRes.status || 400, { error: reapRes.error });
        }
        audit.log({
          ip: clientIp,
          action: 'registry.reap',
          summary: `id=${reapRes.id} pid=${reapRes.pid}`,
          ok: true,
        });
        return sendJson(res, 200, {
          ok: true,
          id: reapRes.id,
          pid: reapRes.pid,
          command: reapRes.command,
        });
      }

      return sendJson(res, 404, { error: 'not found' });
    }

    if (pathname === '/agents/api/backups/capture' && method === 'POST') {
      const capRes = await captureBackups({
        roostrRepoDir: config.roostrRepoDir,
        roostrStateDir: config.roostrStateDir,
        execFileImpl,
      });
      if (!capRes.ok) {
        audit.log({
          ip: clientIp,
          action: 'backups.capture',
          summary: `err=${capRes.error}`,
          ok: false,
        });
        return sendJson(res, capRes.status || 502, { error: capRes.error });
      }
      audit.log({
        ip: clientIp,
        action: 'backups.capture',
        summary: 'captured',
        ok: true,
      });
      return sendJson(res, 200, { ok: true, captured: capRes.captured });
    }

    if (pathname === '/agents/api/sessions/restore' && method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
      const restRes = await restoreWorkspace({
        roostrRepoDir: config.roostrRepoDir,
        roostrStateDir: config.roostrStateDir,
        workspace: body.workspace,
        mode: body.mode,
        version: body.version,
        layout: body.layout,
        execFileImpl,
      });
      if (!restRes.ok) {
        if ((restRes.status || 502) !== 400) {
          audit.log({
            ip: clientIp,
            action: 'sessions.restore',
            summary: `workspace=${String(body.workspace || '')} mode=${String(body.mode || 'sessions')} err=${restRes.error}`,
            ok: false,
          });
        }
        return sendJson(res, restRes.status || 502, { error: restRes.error });
      }
      audit.log({
        ip: clientIp,
        action: 'sessions.restore',
        summary: `workspace=${String(body.workspace).trim()} mode=${restRes.mode}`,
        ok: true,
      });
      return sendJson(res, 200, restRes);
    }

    if (pathname === '/agents/api/muse' && method === 'GET') {
      return sendJson(res, 200, getMuseSnapshot({
        staticDir: config.staticDir,
        statusPath: config.statusPath,
        namesStore,
      }));
    }

    if (pathname === '/agents/api/muse/message' && method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
      const mv = validateMuseMessage(body);
      if (!mv.ok) {
        return sendJson(res, 400, { error: mv.error });
      }
      const relayRes = await sendPioRelayMessage({
        piorelayBase: config.piorelayBase,
        from: session.label || session.sub || 'pio',
        to: mv.value.to,
        subject: mv.value.subject,
        body: mv.value.body,
        project: mv.value.project,
        threadId: mv.value.threadId,
        fetchImpl,
      });
      if (!relayRes.ok) {
        audit.log({
          ip: clientIp,
          action: 'muse.message',
          summary: `to=${mv.value.to} err=${relayRes.error}`,
          ok: false,
        });
        return sendJson(res, relayRes.status || 502, { error: relayRes.error });
      }
      audit.log({
        ip: clientIp,
        action: 'muse.message',
        summary: `to=${mv.value.to} subject=${mv.value.subject.slice(0, 40)}`,
        ok: true,
      });
      return sendJson(res, 200, { ok: true, relay: relayRes.result });
    }

    if (pathname === '/agents/api/muse/messages' && method === 'GET') {
      const agentParam = url.searchParams.get('agent') || '';
      if (!/^[a-z0-9-]{1,32}$/.test(agentParam)) {
        return sendJson(res, 400, { error: 'invalid agent' });
      }
      let limitVal = 20;
      if (url.searchParams.has('limit') && url.searchParams.get('limit') !== '') {
        const rawLimit = url.searchParams.get('limit');
        if (!/^\d+$/.test(rawLimit)) {
          return sendJson(res, 400, { error: 'limit must be between 1 and 50' });
        }
        limitVal = Number.parseInt(rawLimit, 10);
        if (limitVal < 1 || limitVal > 50) {
          return sendJson(res, 400, { error: 'limit must be between 1 and 50' });
        }
      }
      let projectVal = null;
      if (url.searchParams.has('project')) {
        const rawProject = url.searchParams.get('project') || '';
        if (/[\x00-\x1f\x7f-\x9f]/.test(rawProject) || rawProject.length > 64) {
          return sendJson(res, 400, { error: 'invalid project' });
        }
        projectVal = rawProject.trim() || null;
      }
      const relayRes = await fetchPioRelayMessages({
        piorelayBase: config.piorelayBase,
        agent: agentParam,
        project: projectVal,
        limit: limitVal,
        fetchImpl,
      });
      if (!relayRes.ok) {
        return sendJson(res, relayRes.status || 502, { error: relayRes.error });
      }
      return sendJson(res, 200, {
        ok: true,
        agent: relayRes.agent,
        messages: relayRes.messages,
      });
    }

    if (pathname === '/agents/api/names' && method === 'GET') {
      return sendJson(res, 200, namesStore.snapshot());
    }

    if (pathname === '/agents/api/names/override' && method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
      const resMap = namesStore.setOverride(body.slug, body.name, session.label || session.sub);
      if (!resMap.ok) {
        return sendJson(res, resMap.status, { error: resMap.error });
      }
      const cleared = !String(body.name || '').trim();
      audit.log({
        ip: clientIp,
        action: 'names.override',
        summary: `slug=${body.slug} name=${cleared ? '(cleared)' : String(body.name).trim()}`,
        ok: true,
      });
      return sendJson(res, 200, resMap);
    }

    if (pathname === '/agents/api/names/orchestrator' && method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
      if (typeof body.enabled !== 'boolean') {
        return sendJson(res, 400, { error: 'enabled must be a boolean' });
      }
      const resMap = namesStore.setOrchestrator(body.slug, body.enabled, session.label || session.sub);
      if (!resMap.ok) {
        return sendJson(res, resMap.status, { error: resMap.error });
      }
      audit.log({
        ip: clientIp,
        action: 'names.orchestrator',
        summary: `slug=${body.slug} enabled=${body.enabled}`,
        ok: true,
      });
      return sendJson(res, 200, resMap);
    }

    if (pathname === '/agents/api/names/revert' && method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { error: err.message });
      }
      const resMap = namesStore.revertHistory(body.historyId || null, session.label || session.sub);
      if (!resMap.ok) {
        return sendJson(res, resMap.status, { error: resMap.error });
      }
      audit.log({
        ip: clientIp,
        action: 'names.revert',
        summary: `slug=${resMap.reverted.slug}`,
        ok: true,
      });
      return sendJson(res, 200, resMap);
    }

    if (pathname.startsWith('/agents/api/pane/')) {
      const rest = pathname.slice('/agents/api/pane/'.length);
      const parts = rest.split('/');
      const decodedPaneId = decodeSubpath(parts[0] || '');
      const pv = validatePaneId(decodedPaneId);
      if (!pv.ok) {
        return sendJson(res, 400, { error: pv.error });
      }
      const paneId = pv.value;

      if (parts.length === 1 && method === 'GET') {
        const lv = validateLines(url.searchParams.get('lines'));
        if (!lv.ok) {
          return sendJson(res, 400, { error: lv.error });
        }
        try {
          const text = await herdr.readPane(paneId, lv.value);
          return sendJson(res, 200, { text });
        } catch (err) {
          return sendJson(res, err instanceof HerdrError ? 502 : 500, { error: err.message });
        }
      }

      if (parts.length === 2 && parts[1] === 'keys' && method === 'POST') {
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          return sendJson(res, err.statusCode || 400, { error: err.message });
        }
        const kv = validateKeys(body.keys);
        if (!kv.ok) {
          return sendJson(res, 400, { error: kv.error });
        }
        try {
          await herdr.sendKeys(paneId, kv.value);
          audit.log({
            ip: clientIp,
            action: 'pane.keys',
            paneId,
            summary: `keys=${kv.value.join(',')}`,
            ok: true,
          });
          return sendJson(res, 200, { ok: true });
        } catch (err) {
          audit.log({
            ip: clientIp,
            action: 'pane.keys',
            paneId,
            summary: `keys=${kv.value.join(',')} err=${err.message}`,
            ok: false,
          });
          return sendJson(res, err instanceof HerdrError ? 502 : 500, { error: err.message });
        }
      }

      if (parts.length === 2 && parts[1] === 'prompt' && method === 'POST') {
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          return sendJson(res, err.statusCode || 400, { error: err.message });
        }
        const tv = validatePrompt(body.text);
        if (!tv.ok) {
          return sendJson(res, 400, { error: tv.error });
        }
        try {
          const snap = await herdr.getSnapshotObject();
          const targetName = resolveAgentTargetFromSnapshot(snap, paneId);
          if (!targetName) {
            return sendJson(res, 404, { error: 'pane has no active agent in snapshot' });
          }
          await herdr.promptAgent(targetName, tv.value);
          audit.log({
            ip: clientIp,
            action: 'pane.prompt',
            paneId,
            summary: `target=${targetName} len=${tv.value.length}`,
            ok: true,
          });
          return sendJson(res, 200, { ok: true, name: targetName });
        } catch (err) {
          audit.log({
            ip: clientIp,
            action: 'pane.prompt',
            paneId,
            summary: `len=${tv.value.length} err=${err.message}`,
            ok: false,
          });
          return sendJson(res, err instanceof HerdrError ? 502 : 500, { error: err.message });
        }
      }

      if (parts.length === 2 && parts[1] === 'rename' && method === 'POST') {
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          return sendJson(res, err.statusCode || 400, { error: err.message });
        }
        const lv = validatePaneLabel(body.label);
        if (!lv.ok) {
          return sendJson(res, 400, { error: lv.error });
        }
        try {
          await herdr.renamePane(paneId, lv.value);
          audit.log({
            ip: clientIp,
            action: 'pane.rename',
            paneId,
            summary: lv.value ? `label=${lv.value}` : 'cleared',
            ok: true,
          });
          return sendJson(res, 200, { ok: true, label: lv.value });
        } catch (err) {
          audit.log({
            ip: clientIp,
            action: 'pane.rename',
            paneId,
            summary: `err=${err.message}`,
            ok: false,
          });
          return sendJson(res, err instanceof HerdrError ? 502 : 500, { error: err.message });
        }
      }

      if (parts.length === 2 && parts[1] === 'start' && method === 'POST') {
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          return sendJson(res, err.statusCode || 400, { error: err.message });
        }
        const nv = validateAgentName(body.name);
        if (!nv.ok) {
          return sendJson(res, 400, { error: nv.error });
        }
        const kv = validateAgentKind(body.kind);
        if (!kv.ok) {
          return sendJson(res, 400, { error: kv.error });
        }
        const mv = validateOptionalModel(body.model);
        if (!mv.ok) {
          return sendJson(res, 400, { error: mv.error });
        }
        const ev = validateOptionalEffort(body.effort);
        if (!ev.ok) {
          return sendJson(res, 400, { error: ev.error });
        }
        const sv = validateOptionalSessionId(body.session);
        if (!sv.ok) {
          return sendJson(res, 400, { error: sv.error });
        }
        const startOpts = {
          model: mv.value,
          effort: ev.value,
          session: sv.value,
        };
        try {
          await herdr.startAgent(paneId, nv.value, kv.value, startOpts);
          audit.log({
            ip: clientIp,
            action: 'pane.start',
            paneId,
            summary: `name=${nv.value} kind=${kv.value}${mv.value ? ` model=${mv.value}` : ''}${ev.value ? ` effort=${ev.value}` : ''}${sv.value ? ` session=${sv.value}` : ''}`,
            ok: true,
          });
          return sendJson(res, 200, {
            ok: true,
            name: nv.value,
            kind: kv.value,
            model: mv.value,
            effort: ev.value,
            session: sv.value,
          });
        } catch (err) {
          audit.log({
            ip: clientIp,
            action: 'pane.start',
            paneId,
            summary: `name=${nv.value} kind=${kv.value} err=${err.message}`,
            ok: false,
          });
          return sendJson(res, err instanceof HerdrError ? 502 : 500, { error: err.message });
        }
      }

      if (parts.length === 2 && parts[1] === 'split' && method === 'POST') {
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          return sendJson(res, err.statusCode || 400, { error: err.message });
        }
        const dv = validateSplitDirection(body.direction);
        if (!dv.ok) {
          return sendJson(res, 400, { error: dv.error });
        }

        let cwdVal = null;
        if (body.cwd !== undefined && body.cwd !== null && body.cwd !== '') {
          if (typeof body.cwd !== 'string' || /[\x00-\x1f\x7f-\x9f]/.test(body.cwd)) {
            return sendJson(res, 400, { error: 'invalid cwd' });
          }
          const trimmedCwd = body.cwd.trim();
          if (trimmedCwd.startsWith('-')) {
            return sendJson(res, 400, { error: 'invalid cwd' });
          }
          if (trimmedCwd) {
            cwdVal = trimmedCwd;
          }
        }

        let startCfg = null;
        if (body.startAgent !== undefined && body.startAgent !== null) {
          if (typeof body.startAgent !== 'object' || Array.isArray(body.startAgent)) {
            return sendJson(res, 400, { error: 'startAgent must be an object' });
          }
          const sa = body.startAgent;
          const nv = validateAgentName(sa.name);
          if (!nv.ok) return sendJson(res, 400, { error: nv.error });
          const kv = validateAgentKind(sa.kind);
          if (!kv.ok) return sendJson(res, 400, { error: kv.error });
          const mv = validateOptionalModel(sa.model);
          if (!mv.ok) return sendJson(res, 400, { error: mv.error });
          const ev = validateOptionalEffort(sa.effort);
          if (!ev.ok) return sendJson(res, 400, { error: ev.error });
          const sv = validateOptionalSessionId(sa.session);
          if (!sv.ok) return sendJson(res, 400, { error: sv.error });
          startCfg = {
            name: nv.value,
            kind: kv.value,
            opts: { model: mv.value, effort: ev.value, session: sv.value },
          };
        }

        try {
          const splitResult = await herdr.splitPane(paneId, dv.value, cwdVal);
          const newPaneId = typeof splitResult === 'string'
            ? splitResult
            : (splitResult && splitResult.paneId) || null;
          if (startCfg && newPaneId) {
            await herdr.startAgent(newPaneId, startCfg.name, startCfg.kind, startCfg.opts);
          }
          audit.log({
            ip: clientIp,
            action: 'pane.split',
            paneId,
            summary: `direction=${dv.value}${newPaneId ? ` newPane=${newPaneId}` : ''}${startCfg ? ` start=${startCfg.name}:${startCfg.kind}` : ''}`,
            ok: true,
          });
          return sendJson(res, 200, { ok: true, paneId: newPaneId });
        } catch (err) {
          audit.log({
            ip: clientIp,
            action: 'pane.split',
            paneId,
            summary: `direction=${dv.value} err=${err.message}`,
            ok: false,
          });
          return sendJson(res, err instanceof HerdrError ? 502 : 500, { error: err.message });
        }
      }

      if (parts.length === 2 && parts[1] === 'close' && method === 'POST') {
        let body;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          return sendJson(res, err.statusCode || 400, { error: err.message });
        }
        if (body.confirm !== paneId) {
          return sendJson(res, 400, { error: 'confirm must match pane id' });
        }
        try {
          await herdr.closePane(paneId);
          audit.log({
            ip: clientIp,
            action: 'pane.close',
            paneId,
            summary: 'closed',
            ok: true,
          });
          return sendJson(res, 200, { ok: true });
        } catch (err) {
          audit.log({
            ip: clientIp,
            action: 'pane.close',
            paneId,
            summary: `err=${err.message}`,
            ok: false,
          });
          return sendJson(res, err instanceof HerdrError ? 502 : 500, { error: err.message });
        }
      }

      return sendJson(res, 404, { error: 'not found' });
    }

    if (isApi) {
      return sendJson(res, 404, { error: 'not found' });
    }

    // Only GET/HEAD reach static serving
    if (method !== 'GET' && !isHead) {
      return sendText(res, 405, 'method not allowed');
    }

    if (pathname === '/agents') {
      return sendRedirect(res, '/agents/');
    }

    if (pathname === '/agents/control') {
      return sendRedirect(res, '/agents/control/');
    }

    if (pathname === '/agents/names.html') {
      const file = resolveStaticPath(namesPublicDir, 'index.html');
      if (!file) return sendText(res, 404, 'not found');
      return sendFile(res, file, isHead);
    }

    if (pathname.startsWith('/agents/names/')) {
      const decoded = decodeSubpath(pathname.slice('/agents/names/'.length));
      if (decoded === null) return sendText(res, 400, 'bad path');
      const file = resolveStaticPath(namesPublicDir, decoded);
      if (!file) return sendText(res, 404, 'not found');
      return sendFile(res, file, isHead);
    }

    if (pathname.startsWith('/agents/control/')) {
      const decoded = decodeSubpath(pathname.slice('/agents/control/'.length));
      if (decoded === null) return sendText(res, 400, 'bad path');
      const file = resolveStaticPath(controlPublicDir, decoded);
      if (!file) return sendText(res, 404, 'not found');
      return sendFile(res, file, isHead);
    }

    const decoded = decodeSubpath(pathname.slice('/agents/'.length));
    if (decoded === null) return sendText(res, 400, 'bad path');
    const staticFile = resolveStaticPath(config.staticDir, decoded);
    if (!staticFile) return sendText(res, 404, 'not found');
    return sendFile(res, staticFile, isHead);
  }

  return function requestListener(req, res) {
    Promise.resolve(handleRequest(req, res)).catch(() => {
      if (!res.headersSent) {
        sendText(res, 500, 'internal server error');
      } else {
        res.destroy();
      }
    });
  };
}

module.exports = { createApp, getClientIp, safeNextPath };

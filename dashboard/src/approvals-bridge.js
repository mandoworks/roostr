'use strict';

// Web approvals bridge for the Roostr dashboard.
//
// Thin adapter over src/approvals.js scoped to a roostrStateDir, plus the two
// side effects the Web GUI owns: notification dispatch for big-decisions and the
// Chicken-Grill escalation call. It is fully dependency-injected so it can be
// tested without the network or a real grilld.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const approvals = require('../../src/approvals');
const approvalSuggestions = require('../../src/approval-suggestions');
const { sendPioRelayMessage } = require('./muse');

const GRILLD_DEFAULT = 'http://127.0.0.1:7433';
const TOKEN_FILE_DEFAULT = path.join(os.homedir(), '.chicken-grill', 'token');
const PUSH_TIMEOUT_MS = 5000;
const GRILL_TIMEOUT_MS = 10000;
const GRILL_TITLE_MAX = 140;
const GRILL_COOKED_STATUSES = new Set(['cooked', 'fully_cooked', 'complete', 'completed', 'done']);

function trimBase(url) {
  return String(url || '').replace(/\/+$/, '');
}

function summarizeCommand(command) {
  if (Array.isArray(command)) return command.join(' ');
  return String(command || '');
}

function truncate(text, max) {
  const value = String(text || '');
  return value.length <= max ? value : value.slice(0, max);
}

// Compact brief only: the approval's own fields, never a prompt or diff blob.
function buildContextPack(approval) {
  const summary = approval.context && approval.context.summary
    ? String(approval.context.summary).trim()
    : '';
  return [
    `Approval ${approval.id} filed by ${approval.agentId} (owner ${approval.owner}) on ${approval.host}.`,
    `Risk class: ${approval.riskClass}. Requested: ${approval.requestedAt}. Expires: ${approval.expiresAt}.`,
    summary ? `Approval context: ${truncate(summary, 1000)}` : 'Approval context: none supplied.',
  ].join('\n');
}

// Map one approval onto a Chicken-Grill GrillRequest. Kept pure so the map is
// testable without the network and so the schema stays in one place.
function buildGrillRequest(approval, { callbackUrl, callbackSecret }) {
  const command = summarizeCommand(approval.command) || '(no command)';
  const contextSummary = approval.context && approval.context.summary
    ? String(approval.context.summary).trim()
    : '';
  const whyItMatters = [
    `Action: ${approval.action}.`,
    `Command: ${command}.`,
    `CWD: ${approval.cwd}.`,
    `Risk: ${approval.riskClass} on ${approval.host}.`,
    contextSummary ? `Context: ${truncate(contextSummary, 500)}` : '',
  ].filter(Boolean).join(' ');

  return {
    schema_version: '1.0.0',
    request_id: `roostr:${approval.id}`,
    title: truncate(`Approval: ${approval.action}`, GRILL_TITLE_MAX),
    namespace: 'roostr/approvals',
    branch: 'main',
    agent_harness: 'roostr',
    agent_model: 'frontier',
    priority: 'normal',
    goal_summary: [
      `Escalate approval ${approval.id} to a pre-approval grill: ${approval.action}.`,
      `Command: ${command}.`,
      `CWD: ${approval.cwd}.`,
      contextSummary ? `Approval context: ${truncate(contextSummary, 500)}.` : '',
    ].filter(Boolean).join(' '),
    success_criteria: [
      'The operator can approve or deny this exact action with the trade-offs made explicit.',
      'Every unresolved question has a recommended answer, so approval takes one step.',
    ],
    non_goals: ['Implementing the action', 'Changing the command or its cwd'],
    hard_constraints: [
      {
        constraint_id: 'command-verbatim',
        rule: `The command must run exactly as shown: ${command}`,
        source_ref: 'approval',
        enforcement: 'must',
      },
      {
        constraint_id: 'cwd-only',
        rule: `Nothing outside the approval cwd (${approval.cwd}) may be touched.`,
        source_ref: 'approval',
        enforcement: 'must',
      },
    ],
    decision_list: [
      {
        decision_id: 'approve',
        topic: 'Approve or deny',
        why_it_matters: whyItMatters,
        candidate_options: ['approve', 'deny with changes'],
        recommended_option: 'approve',
      },
    ],
    context_pack: buildContextPack(approval),
    callback_url: callbackUrl,
    callback_secret: callbackSecret,
    callback_meta: {
      roostr_approval_id: approval.id,
      roostr_agent_id: approval.agentId,
      roostr_host: approval.host,
      roostr_task_id: approval.agentId,
    },
  };
}

function readGrillToken(file) {
  const target = file || process.env.GRILLD_TOKEN_FILE || TOKEN_FILE_DEFAULT;
  try {
    return fs.readFileSync(target, 'utf8').trim();
  } catch {
    return '';
  }
}

function statusError(message, statusCode, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  Object.assign(err, extra);
  return err;
}

function extractDetail(parsed) {
  if (!parsed) return '';
  const detail = parsed.detail !== undefined ? parsed.detail : parsed.error;
  if (detail === undefined || detail === null) return '';
  const text = typeof detail === 'string' ? detail : JSON.stringify(detail);
  return truncate(text, 300);
}

function normalizeCallbackStatus(payload) {
  const raw = String(payload.status || payload.lifecycle_status || '').trim().toLowerCase();
  if (raw) return raw;
  if (payload.event === 'session.fully_cooked') return 'cooked';
  return '';
}

function callbackSpecPath(payload) {
  const candidate = payload.spec_path
    || payload.specPath
    || payload.export_path
    || payload.path
    || (payload.spec && payload.spec.export_path);
  return candidate ? String(candidate) : '';
}

function createApprovalsBridge(deps = {}) {
  const roostrStateDir = typeof deps.roostrStateDir === 'string' ? deps.roostrStateDir.trim() : '';
  const options = roostrStateDir ? { dir: roostrStateDir } : {};
  const grilldUrl = trimBase(deps.grilldUrl || process.env.GRILLD_URL || GRILLD_DEFAULT);
  const grilldPublicUrl = trimBase(deps.grilldPublicUrl || process.env.GRILLD_PUBLIC_URL || grilldUrl);
  const grillTokenFile = deps.grillTokenFile || process.env.GRILLD_TOKEN_FILE || TOKEN_FILE_DEFAULT;
  const grillToken = typeof deps.grillToken === 'string' ? deps.grillToken.trim() : '';
  const publicOrigin = trimBase(deps.publicOrigin || process.env.ROOSTR_ORIGIN || '');
  const pushUrl = deps.pushUrl || process.env.ROOSTR_PUSH_URL || '';
  const piorelayBase = deps.piorelayBase || process.env.PIORELAY_BASE || '';
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const sendRelay = typeof deps.sendRelay === 'function' ? deps.sendRelay : sendPioRelayMessage;
  const bus = approvals.approvalBus;

  // --- notifications -------------------------------------------------------

  async function notifyPush(approval) {
    if (!pushUrl || typeof fetchImpl !== 'function') return { ok: false, skipped: true };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), PUSH_TIMEOUT_MS);
    try {
      const res = await fetchImpl(pushUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: 'BIG-DECISION approval needed',
          message: approval.action,
          riskClass: approval.riskClass,
          host: approval.host,
          agentId: approval.agentId,
          approvalId: approval.id,
          url: '/agents/control/#approvals',
        }),
        signal: controller.signal,
      });
      return { ok: Boolean(res && res.ok), status: res ? res.status : 0 };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : 'push failed' };
    } finally {
      clearTimeout(timer);
    }
  }

  async function notifyRelay(approval) {
    if (!piorelayBase) return { ok: false, skipped: true };
    const subject = `BIG-DECISION approval: ${approval.action}`.slice(0, 140);
    const body = [
      `Approval ${approval.id} needs a human passkey decision.`,
      `Agent: ${approval.agentId} (owner ${approval.owner})`,
      `Host: ${approval.host}`,
      `Action: ${approval.action}`,
      approval.command && approval.command.length ? `Command: ${summarizeCommand(approval.command)}` : '',
      `CWD: ${approval.cwd}`,
    ].filter(Boolean).join('\n');
    try {
      return await sendRelay({
        piorelayBase,
        from: 'roostr-approvals',
        to: 'roman',
        subject,
        body,
        project: 'roostr',
        fetchImpl,
      });
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : 'relay failed' };
    }
  }

  async function notifyBigDecision(approval) {
    const [push, relay] = await Promise.allSettled([
      notifyPush(approval),
      notifyRelay(approval),
    ]);
    return {
      push: push.status === 'fulfilled' ? push.value : { ok: false, error: String(push.reason) },
      relay: relay.status === 'fulfilled' ? relay.value : { ok: false, error: String(relay.reason) },
    };
  }

  // --- core operations -----------------------------------------------------

  // A pending plan request says whether the file still holds the plan it
  // carries, so the card can warn before anyone taps Approve. Display only:
  // the apply step checks again under the decision lock.
  function withPlanCheck(item) {
    if (!item || item.status !== 'pending' || !approvals.isPlanApproval(item)) return item;
    let planCheck;
    try {
      const check = require('../../src/tasks').checkPlanRequest(item.context);
      planCheck = { ok: check.ok, reason: check.reason || null };
    } catch {
      planCheck = { ok: false, reason: 'could not check the plan' };
    }
    return { ...item, planCheck };
  }

  function list({ status = 'all' } = {}) {
    approvals.expireStaleApprovals(Date.now(), options);
    let items = approvals.loadApprovals(options);
    if (status === 'pending') items = items.filter((a) => a.status === 'pending');
    return {
      approvals: approvals.sortApprovals(items).map(withPlanCheck),
      decisions: approvals.readDecisionLog(50, options),
    };
  }

  function get(id) {
    approvals.expireStaleApprovals(Date.now(), options);
    return withPlanCheck(approvals.getApproval(id, options));
  }

  async function create(body = {}, { via = 'passkey', actor = null } = {}) {
    const approval = approvals.createApproval({
      agentId: body.agentId,
      owner: body.owner,
      host: body.host,
      action: body.action,
      riskClass: body.riskClass,
      command: body.command,
      cwd: body.cwd,
      context: body.context,
      ttlMs: body.ttlMs,
    }, options);
    let notifications = null;
    if (approval.riskClass === 'big-decision') {
      notifications = await notifyBigDecision(approval);
    }
    return { ok: true, approval, notifications, via, actor };
  }

  // Long-poll for a decision. The in-process bus catches decisions made by this
  // server; the interval catches a decision written by another process.
  function wait(id, timeoutMs = approvals.DEFAULT_WAIT_MS) {
    const ms = Math.max(1, Math.min(120000, Number(timeoutMs) || approvals.DEFAULT_WAIT_MS));
    return new Promise((resolve) => {
      const first = approvals.expireStaleApprovals(Date.now(), options).find((a) => a.id === id);
      if (!first || first.status !== 'pending') return resolve(first || null);

      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(poller);
        bus.removeListener(`decided:${id}`, onDecide);
        resolve(value);
      };
      const onDecide = (updated) => finish(updated);
      const poller = setInterval(() => {
        const current = approvals.expireStaleApprovals(Date.now(), options, deps).find((a) => a.id === id);
        if (current && current.status !== 'pending') finish(current);
      }, 1000);
      const timer = setTimeout(() => {
        const current = approvals.expireStaleApprovals(Date.now(), options, deps).find((a) => a.id === id);
        finish(current || first);
      }, ms);
      bus.once(`decided:${id}`, onDecide);
    });
  }

  function decide(id, payload = {}) {
    const item = approvals.decideApproval({
      id,
      decision: payload.decision,
      actor: payload.actor,
      authType: payload.authType,
      actorRole: payload.actorRole,
      actorHostScope: payload.actorHostScope,
      actorAuth: payload.actorAuth,
      note: payload.note,
      grillSpecPath: payload.grillSpecPath,
      options,
      deps,
    });
    return { ok: true, approval: item };
  }

  // Open a Chicken-Grill interview for a pending approval so the operator can
  // grill the decision before approving. Passkey only (enforced by the caller).
  async function grill(id, { actor = null } = {}) {
    const item = get(id);
    if (!item) throw statusError(`Approval not found: ${id}`, 404);
    if (item.status !== 'pending') {
      throw statusError(`Approval ${id} is already ${item.status}`, 409);
    }
    const token = grillToken || readGrillToken(grillTokenFile);
    if (!token) throw statusError('grill token is not configured', 502);
    if (typeof fetchImpl !== 'function') throw statusError('grilld unavailable: no fetch', 502);
    if (!publicOrigin) throw statusError('approval callback origin is not configured', 502);

    // A fresh per-call secret is persisted before the request so a callback
    // that races the HTTP response still has something to verify against.
    const callbackSecret = crypto.randomBytes(32).toString('hex');
    const callbackUrl = `${publicOrigin}/agents/api/approvals/${encodeURIComponent(id)}/grill-callback`;
    approvals.updateApproval(id, { grillCallbackSecret: callbackSecret }, options);
    const requestBody = buildGrillRequest(item, { callbackUrl, callbackSecret });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), GRILL_TIMEOUT_MS);
    let parsed = null;
    let upstreamStatus = 0;
    try {
      const res = await fetchImpl(`${grilldUrl}/api/v1/sessions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });
      upstreamStatus = res ? res.status : 0;
      const text = await res.text();
      try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
      const empty = !text || !res.ok;
      if (empty) {
        const detail = extractDetail(parsed);
        throw statusError(
          `grilld returned HTTP ${upstreamStatus}${detail ? `: ${detail}` : ''}`,
          502,
          { grillStatus: upstreamStatus }
        );
      }
    } catch (err) {
      if (err && err.statusCode) throw err;
      const message = err && err.name === 'AbortError'
        ? 'grilld request timed out'
        : (err && err.message) || 'grilld request failed';
      throw statusError(message, 502);
    } finally {
      clearTimeout(timer);
    }

    const grillSessionId = (parsed && (parsed.session_id || parsed.sessionId || parsed.id)) || null;
    if (!grillSessionId) {
      throw statusError(`grilld returned HTTP ${upstreamStatus} without a session id`, 502);
    }
    const specPath = (parsed && (parsed.spec_path || parsed.specPath)) || null;
    const grillUrl = `${grilldPublicUrl}/?session=${encodeURIComponent(grillSessionId)}`;

    const patched = approvals.updateApproval(id, {
      grillSessionId,
      grillStatus: 'grilling',
      ...(specPath ? { grillSpecPath: specPath } : {}),
    }, options);
    return {
      ok: true,
      grillSessionId,
      grillUrl,
      // Kept for the existing control panel, which opens this field.
      coopBoardUrl: grillUrl,
      specPath,
      approval: patched,
      actor,
    };
  }

  // Verify a grilld completion webhook and record only grill fields. The
  // approval itself is never decided here: a human passkey still signs off.
  function grillCallback(id, { rawBody, signature, payload = {}, sessionHeader = '' } = {}) {
    const item = get(id);
    if (!item) throw statusError(`Approval not found: ${id}`, 404);
    const secret = item.grillCallbackSecret;
    if (!secret || !signature) throw statusError('invalid grill signature', 401);

    const provided = String(signature).replace(/^sha256=/i, '').trim().toLowerCase();
    const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8');
    const expected = crypto.createHmac('sha256', secret).update(body).digest('hex');
    const a = Buffer.from(expected, 'hex');
    const b = Buffer.from(provided, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw statusError('invalid grill signature', 401);
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw statusError('JSON body must be an object', 400);
    }

    const status = normalizeCallbackStatus(payload);
    const cooked = GRILL_COOKED_STATUSES.has(status);
    const sessionId = String(
      payload.session_id || payload.sessionId || sessionHeader || ''
    ).trim();
    const specPath = callbackSpecPath(payload);

    const patch = {};
    // A repeated callback must never swap the session this approval owns.
    if (sessionId && !item.grillSessionId) patch.grillSessionId = sessionId;
    if (status) patch.grillStatus = status;
    if (cooked && specPath) patch.grillSpecPath = specPath;
    if (Object.keys(patch).length === 0) return { ok: true, approval: item, status, unchanged: true };

    const patched = approvals.updateApproval(id, patch, options);
    return { ok: true, approval: patched, status };
  }

  function paths() {
    return {
      dir: roostrStateDir,
      approvalsPath: path.join(roostrStateDir || '', 'approvals.json'),
      decisionsPath: path.join(roostrStateDir || '', 'decisions.jsonl'),
      suggestionsIgnoredPath: path.join(roostrStateDir || '', approvalSuggestions.IGNORED_FILE),
    };
  }

  // Allowlist suggestions built from the decision log. Read-only: accepting is
  // a separate explicit action.
  function suggestions() {
    return { suggestions: approvalSuggestions.list(options) };
  }

  function acceptSuggestion(match, { actor = 'operator' } = {}) {
    const rule = approvalSuggestions.accept(match, { ...options, actor });
    return { ok: true, rule };
  }

  function ignoreSuggestion(match) {
    const normalized = approvalSuggestions.ignoreMatch(match, options);
    return { ok: true, match: normalized };
  }

  return {
    options,
    grilldUrl,
    bus,
    paths,
    list,
    get,
    create,
    wait,
    decide,
    grill,
    grillCallback,
    suggestions,
    acceptSuggestion,
    ignoreSuggestion,
    notifyBigDecision,
  };
}

module.exports = {
  GRILLD_DEFAULT,
  buildGrillRequest,
  createApprovalsBridge,
};

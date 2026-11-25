'use strict';

// Web approvals bridge for the Roostr dashboard.
//
// Thin adapter over src/approvals.js scoped to a roostrStateDir, plus the two
// side effects the Web GUI owns: notification dispatch for big-decisions and the
// Chicken-Grill escalation call. It is fully dependency-injected so it can be
// tested without the network or a real grilld.

const path = require('node:path');

const approvals = require('../../src/approvals');
const approvalSuggestions = require('../../src/approval-suggestions');
const { sendPioRelayMessage } = require('./muse');

const GRILLD_DEFAULT = 'http://127.0.0.1:7433';
const PUSH_TIMEOUT_MS = 5000;
const RELAY_TIMEOUT_MS = 5000;

function trimBase(url) {
  return String(url || '').replace(/\/+$/, '');
}

function summarizeCommand(command) {
  if (Array.isArray(command)) return command.join(' ');
  return String(command || '');
}

function createApprovalsBridge(deps = {}) {
  const roostrStateDir = typeof deps.roostrStateDir === 'string' ? deps.roostrStateDir.trim() : '';
  const options = roostrStateDir ? { dir: roostrStateDir } : {};
  const grilldUrl = trimBase(deps.grilldUrl || process.env.GRILLD_URL || GRILLD_DEFAULT);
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

  function list({ status = 'all' } = {}) {
    approvals.expireStaleApprovals(Date.now(), options);
    let items = approvals.loadApprovals(options);
    if (status === 'pending') items = items.filter((a) => a.status === 'pending');
    return {
      approvals: approvals.sortApprovals(items),
      decisions: approvals.readDecisionLog(50, options),
    };
  }

  function get(id) {
    approvals.expireStaleApprovals(Date.now(), options);
    return approvals.getApproval(id, options);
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
        const current = approvals.expireStaleApprovals(Date.now(), options).find((a) => a.id === id);
        if (current && current.status !== 'pending') finish(current);
      }, 1000);
      const timer = setTimeout(() => {
        const current = approvals.expireStaleApprovals(Date.now(), options).find((a) => a.id === id);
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
    if (!item) {
      const err = new Error(`Approval not found: ${id}`);
      err.statusCode = 404;
      throw err;
    }
    if (item.status !== 'pending') {
      const err = new Error(`Approval ${id} is already ${item.status}`);
      err.statusCode = 409;
      throw err;
    }
    if (typeof fetchImpl !== 'function') {
      const err = new Error('grilld unavailable: no fetch');
      err.statusCode = 502;
      throw err;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RELAY_TIMEOUT_MS);
    let parsed = null;
    try {
      const res = await fetchImpl(`${grilldUrl}/api/v1/sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: item.action,
          command: summarizeCommand(item.command),
          context: item.context,
          meta: { approvalId: item.id, agentId: item.agentId, host: item.host },
        }),
        signal: controller.signal,
      });
      const text = await res.text();
      try { parsed = text ? JSON.parse(text) : null; } catch { parsed = { raw: text }; }
      if (!res.ok) {
        const err = new Error((parsed && parsed.error) || `grilld returned HTTP ${res.status}`);
        err.statusCode = 502;
        throw err;
      }
    } catch (err) {
      if (err && err.statusCode) throw err;
      const wrapped = new Error(err && err.name === 'AbortError' ? 'grilld request timed out' : (err && err.message) || 'grilld request failed');
      wrapped.statusCode = 502;
      throw wrapped;
    } finally {
      clearTimeout(timer);
    }

    const grillSessionId = (parsed && (parsed.id || parsed.sessionId || parsed.session_id)) || null;
    const specPath = (parsed && (parsed.specPath || parsed.spec_path)) || null;
    const coopBoardUrl = (parsed && (parsed.coopBoardUrl || parsed.coop_board_url || parsed.url))
      || (grillSessionId ? `${grilldUrl}/coop/${grillSessionId}` : `${grilldUrl}/coop`);

    const patched = approvals.updateApproval(id, {
      grillSessionId,
      ...(specPath ? { grillSpecPath: specPath } : {}),
    }, options);
    return { ok: true, grillSessionId, coopBoardUrl, specPath, approval: patched, actor };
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
    suggestions,
    acceptSuggestion,
    ignoreSuggestion,
    notifyBigDecision,
  };
}

module.exports = {
  GRILLD_DEFAULT,
  createApprovalsBridge,
};

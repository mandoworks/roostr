'use strict';
// First-class approvals for Roostr Standalone P2.
//
// An approval is a durable object an agent files when it needs a human (or the
// resident operator) to sign off before it acts. It lives in
// ~/.roostr/approvals.json (active + recent) and every decision or timeout is
// appended to ~/.roostr/decisions.jsonl as an audit trail.
//
// The lifecycle is the "hybrid 60s long-poll -> zero-RAM exit & wakeup":
//   request  create the approval and mark the worker waiting-approval.
//   wait     long-poll for up to 60s; if undecided, hibernate the worker
//            (state waiting-approval, hibernated true, rssKb 0) and exit 0 so
//            the heavy agent process dies and frees its RAM.
//   decide   record the decision. If the worker was hibernated, auto-resume it
//            from its stored session id with the signed decision (and any
//            cooked Chicken-Grill spec path) injected into the prompt.
//
// Authority rules (see docs/roostr-standalone.md section 4):
//   routine      passkey on any host, OR the Hermita resident-operator token when
//                host === 'ovh'. Mac routine requires a human passkey session.
//   big-decision human passkey session only; a token is rejected with 403.
// A "human passkey session" is actorAuth === 'passkey-session', which only the
// dashboard sets after WebAuthn. A CLI or TUI passkey claim is refused with 403
// wherever a session is required.
//
// Zero external dependencies (Node >= 22). Every write is atomic and mode 0600.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const stateDir = require('./state-dir');
const state = require('./state');
const runner = require('./runner');
const t3 = require('./t3');
const approvePolicy = require('./approve-policy');

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const PLAN_MIN_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_WAIT_MS = 60 * 1000;
// A resume must not fork a second client on a session the old process still
// holds. Signal the stored pid, give it this long to leave, then spawn anyway.
const RESUME_SIGNAL_WAIT_MS = 2000;
const RESUME_RETRY_MS = 3000;
const VALID_RISK_CLASSES = new Set(['routine', 'big-decision']);
// `answered` is written by the daemon's T3 unblock reconciliation: the operator
// (or the agent itself) answered the native question in T3, so the mirrored
// approval closes without a Roostr decision.
const VALID_STATUSES = new Set(['pending', 'approved', 'denied', 'denied-timeout', 'answered']);
const VALID_DECISIONS = new Set(['approved', 'denied']);
const VALID_AUTH_TYPES = new Set(['passkey', 'token']);
// The only actorAuth value that stands for a verified WebAuthn session. The
// dashboard sets it after its own passkey check. The CLI always records
// `cli-passkey`, the TUI the same, and a passkey call that names nothing is an
// unverified claim. None of those can decide where a human session is required.
const PASSKEY_SESSION = 'passkey-session';
const PASSKEY_UNVERIFIED = 'passkey-unverified';

const DIR_ENV_NAMES = ['ROOSTR_STATE_DIR', 'CREW_BOARD_STATE_DIR'];

// In-process fan-out for the dashboard long-poll. Every decision and TTL
// expiry emits `decided:<id>`; creation emits `created`.
const approvalBus = new EventEmitter();
approvalBus.setMaxListeners(200);

// Promises for in-flight auto-resumes, keyed by approval id, so a caller (or a
// test) can await the wakeup spawned by decideApproval.
const pendingResumes = new Map();

// --- paths -----------------------------------------------------------------

// Resolve one state file. Explicit options win so tests and the dashboard bridge
// can point at an isolated dir without touching process.env:
//   options.file  an exact path
//   options.dir   a directory holding every file
//   options.env   an env object to read ROOSTR_*/CREW_BOARD_* overrides from
//   otherwise     src/state-dir.js resolvePath (process.env + ~/.roostr/)
function resolveFile(relPath, fileEnvNames, options = {}) {
  if (options.file) return options.file;
  if (options.dir) return path.join(options.dir, relPath);
  const env = options.env;
  if (env) {
    for (const name of fileEnvNames) {
      if (env[name]) return env[name];
    }
    for (const name of DIR_ENV_NAMES) {
      if (env[name]) return path.join(env[name], relPath);
    }
  }
  return stateDir.resolvePath(relPath, fileEnvNames, { dirEnvNames: DIR_ENV_NAMES });
}

function approvalsFile(options = {}) {
  return resolveFile('approvals.json', ['ROOSTR_APPROVALS', 'CREW_BOARD_APPROVALS'], options);
}

function decisionsFile(options = {}) {
  return resolveFile('decisions.jsonl', ['ROOSTR_DECISIONS', 'CREW_BOARD_DECISIONS'], options);
}

function registryFile(options = {}) {
  return resolveFile('registry.json', ['ROOSTR_REGISTRY', 'CREW_BOARD_REGISTRY'], options);
}

function logsDir(options = {}) {
  return resolveFile('logs', [], options);
}

function tokensFile(options = {}) {
  return resolveFile('tokens.json', ['ROOSTR_TOKENS'], options);
}

// --- storage ---------------------------------------------------------------

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readJsonFile(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

// Atomic, owner-only write: temp file in the same dir, chmod 0600, rename.
function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch { /* non-POSIX fs */ }
    fs.renameSync(tmp, file);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* already gone */ }
    throw err;
  }
}

function loadApprovals(options = {}) {
  const data = readJsonFile(approvalsFile(options), null);
  if (Array.isArray(data)) return data.filter(isPlainObject);
  if (data && Array.isArray(data.approvals)) return data.approvals.filter(isPlainObject);
  return [];
}

function saveApprovals(approvals, options = {}) {
  const body = JSON.stringify(
    { schema: 1, updatedAt: new Date().toISOString(), approvals },
    null,
    2
  ) + '\n';
  writeAtomic(approvalsFile(options), body);
}

function appendDecisionLog(entry, options = {}) {
  const file = decisionsFile(options);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const exists = fs.existsSync(file);
  fs.appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 });
  if (!exists) {
    try { fs.chmodSync(file, 0o600); } catch { /* non-POSIX fs */ }
  }
}

// The most recent decision/expiry records, oldest first within the returned
// window. `limit <= 0` returns every record. Bad lines are skipped.
function readDecisionLog(limit = 50, options = {}) {
  const file = decisionsFile(options);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (isPlainObject(parsed)) out.push(parsed);
    } catch {
      // Skip a torn line.
    }
  }
  if (!Number.isFinite(limit) || limit <= 0) return out;
  return out.slice(-Math.floor(limit));
}

// --- lifecycle -------------------------------------------------------------

function getApproval(id, options = {}) {
  if (typeof id !== 'string' || !id) return null;
  return loadApprovals(options).find((a) => a.id === id) || null;
}

// Transition any pending approval whose TTL has elapsed to denied-timeout.
// Never a silent approval: an unanswered request expires as a denial.
function expireStaleApprovals(now = Date.now(), options = {}, deps = {}) {
  const expired = [];
  const list = state.withFileLock(approvalsFile(options), () => {
  const items = loadApprovals(options);
  let changed = false;
  for (const item of items) {
    if (item.status !== 'pending') continue;
    const expiresMs = Date.parse(item.expiresAt);
    if (!Number.isFinite(expiresMs) || now < expiresMs) continue;
    item.status = 'denied-timeout';
    item.decidedAt = new Date(now).toISOString();
    item.decidedBy = 'system:ttl';
    item.decisionNote = 'Expired after TTL without approval';
    changed = true;
    expired.push(item);
    appendDecisionLog({ event: 'decision', ...item }, options);
    approvalBus.emit(`decided:${item.id}`, item);
  }
  if (changed) saveApprovals(items, options);
  return items;
  });
  // A denial that never reaches the worker leaves a silent hibernated row, so
  // expiry resumes it exactly like a human denial (or fails it loudly when the
  // thread id needed for a T3 send is gone).
  for (const item of expired) queueTimeoutResume(item, options, deps);
  return list;
}

// Resume (or fail) the worker behind an approval that just expired. Runs off
// the approvals lock: the resume spawns a process and patches the registry.
function queueTimeoutResume(item, options = {}, deps = {}) {
  if (isT3Question(item)) {
    let worker = null;
    try {
      worker = findWorkerForApproval(item, options);
    } catch {
      worker = null;
    }
    const threadId = (worker && worker.session) || (item.context && item.context.threadId);
    if (!threadId) {
      try {
        patchWorker(item.agentId, {
          state: 'failed',
          hibernated: false,
          pendingApprovalId: null,
          resumeError: 'denied-timeout: no t3 thread to send the denial into',
          rssKb: null,
          updatedAt: new Date().toISOString(),
          lastHeartbeat: new Date().toISOString(),
        }, options);
      } catch {
        // The approval stays denied-timeout either way.
      }
      return null;
    }
  }
  return maybeResumeAfterDecision(item, { options, deps: { ...deps, forceResume: true } });
}

function normalizeCommand(command) {
  if (Array.isArray(command)) return command.map(String).filter((c) => c !== '');
  if (command === undefined || command === null || command === '') return [];
  return [String(command)];
}

// The resolved argv that actually runs, when the caller can supply it. A bare
// string is accepted as the single argv element it would exec.
function normalizeArgv(argv) {
  if (Array.isArray(argv)) return argv.map(String).filter((part) => part !== '');
  if (argv === undefined || argv === null || argv === '') return [];
  return [String(argv)];
}

function normalizeContext(context) {
  if (isPlainObject(context)) return context;
  if (context === undefined || context === null) return { summary: '' };
  return { summary: String(context) };
}

function isPlanContext(context) {
  return isPlainObject(context) && context.kind === 'plan';
}

function isPlanApproval(item) {
  return Boolean(item && isPlanContext(item.context));
}

function buildApproval(input = {}, now = Date.now()) {
  if (!isPlainObject(input)) throw new Error('createApproval requires an input object');
  // Approving a plan is always a big decision, so only a dashboard passkey
  // session can decide it, whatever risk class the caller named.
  const riskClass = isPlanContext(input.context) ? 'big-decision' : (input.riskClass || 'routine');
  if (!VALID_RISK_CLASSES.has(riskClass)) {
    const err = new Error(`Invalid riskClass: ${riskClass} (expected routine or big-decision)`);
    err.statusCode = 400;
    throw err;
  }
  if (!input.agentId || !input.action) {
    const err = new Error('agentId and action are required');
    err.statusCode = 400;
    throw err;
  }
  let ttlMs = Number(input.ttlMs) > 0 ? Number(input.ttlMs) : DEFAULT_TTL_MS;
  // A plan request waits for a person who may be away from the screen: it never
  // expires in under 24 hours, whatever the caller asks for.
  if (isPlanContext(input.context) && ttlMs < PLAN_MIN_TTL_MS) ttlMs = PLAN_MIN_TTL_MS;
  const host = String(input.host || 'ovh').toLowerCase();
  // argv is the command that runs; command is the human-readable string. When
  // only argv is given, it fills command so the record and the UI still read.
  const argv = normalizeArgv(input.argv);
  const command = normalizeCommand(input.command);
  return {
    id: `apr_${now}_${crypto.randomBytes(3).toString('hex')}`,
    agentId: String(input.agentId),
    owner: String(input.owner || 'orchestrator'),
    host,
    action: String(input.action),
    command: command.length > 0 ? command : argv.slice(),
    argv,
    cwd: String(input.cwd || process.cwd()),
    riskClass,
    context: normalizeContext(input.context),
    status: 'pending',
    requestedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlMs).toISOString(),
    decidedAt: null,
    decidedBy: null,
    authType: null,
    actorAuth: null,
    decisionNote: null,
    grillSessionId: null,
    grillSpecPath: input.grillSpecPath ? String(input.grillSpecPath) : null,
    grillCallbackSecret: null,
    grillStatus: null,
  };
}

function createApproval(input = {}, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const item = buildApproval(input, now);
  state.withFileLock(approvalsFile(options), () => {
    const list = expireStaleApprovals(now, options);
    list.push(item);
    saveApprovals(list, options);
  });
  approvalBus.emit('created', item);
  startNotification(item, options);
  return item;
}

// --- push notification -----------------------------------------------------

// In-flight sends keyed by approval id, so a short-lived CLI can await its own
// send before exiting. A send never throws and never changes the approval.
const pendingNotifications = new Map();

// The notify settings for this state dir: an explicit `options.notifyConfig`
// wins (tests), then the config.json beside an explicit state dir, then the
// user's config. A read failure is "off".
function notifyConfigFor(options = {}) {
  if (Object.prototype.hasOwnProperty.call(options, 'notifyConfig')) return options.notifyConfig || null;
  try {
    const config = require('./config');
    if (options.dir) return config.loadRaw(path.join(options.dir, 'config.json')).config.notify || null;
    return config.loadConfig().config.notify || null;
  } catch {
    return null;
  }
}

function startNotification(item, options = {}) {
  if (!item || item.riskClass !== 'big-decision') return null;
  const settings = notifyConfigFor(options);
  const notify = require('./notify');
  if (!notify.settings(settings)) return null;
  const promise = notify.send(item, settings, options.notifyDeps || {})
    .catch(() => ({ ok: false, error: 'send failed' }));
  pendingNotifications.set(item.id, promise);
  promise.finally(() => pendingNotifications.delete(item.id));
  return promise;
}

// The send started for this approval, or null when none was started.
function notificationFor(id) {
  return pendingNotifications.get(id) || null;
}

// --- plan approvals ----------------------------------------------------------

// The pending request for exactly this tasks file and plan hash, if any.
function findPendingPlan(list, { tasksFile, planHash } = {}) {
  return (Array.isArray(list) ? list : []).find((a) => a
    && a.status === 'pending'
    && isPlanApproval(a)
    && a.context.tasksFile === tasksFile
    && a.context.planHash === planHash) || null;
}

// File at most one pending plan request per tasks file and hash. A second call
// returns the pending one with `created: false`.
function createPlanApproval(input = {}, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const ctx = isPlainObject(input.context) ? input.context : {};
  if (ctx.kind !== 'plan' || typeof ctx.tasksFile !== 'string' || !path.isAbsolute(ctx.tasksFile)
    || typeof ctx.planHash !== 'string' || !/^[0-9a-f]{64}$/.test(ctx.planHash)) {
    const err = new Error('a plan approval needs context.kind "plan", an absolute tasksFile and a planHash');
    err.statusCode = 400;
    throw err;
  }
  const result = state.withFileLock(approvalsFile(options), () => {
    const list = expireStaleApprovals(now, options);
    const existing = findPendingPlan(list, ctx);
    if (existing) return { approval: existing, created: false };
    const item = buildApproval({ ...input, riskClass: 'big-decision' }, now);
    list.push(item);
    saveApprovals(list, options);
    return { approval: item, created: true };
  });
  if (result.created) {
    approvalBus.emit('created', result.approval);
    startNotification(result.approval, options);
  }
  return result;
}

// Write the approval block into the tasks file after a decision. Only an
// approved big-decision decided by a verified dashboard passkey session
// writes; everything else records why it did not. `actorAuth` on the item is
// what decideApproval resolved, so a caller cannot name itself a session
// without going through resolvePasskeyAuth, and the CLI never passes one.
// Runs inside decideApproval's lock on the approvals file, after the decision
// fields are set and before they are saved, so nobody sees an approved plan
// request without its outcome. Touches only the tasks file.
function applyPlanDecision(item, deps = {}) {
  if (!isPlanApproval(item) || item.status !== 'approved') return null;
  let result;
  if (item.riskClass !== 'big-decision' || item.authType !== 'passkey' || item.actorAuth !== PASSKEY_SESSION) {
    result = { applied: false, reason: 'not decided by a verified dashboard passkey session' };
  } else {
    try {
      const tasks = deps.tasks || require('./tasks');
      result = tasks.applyPlanApproval(item.context, {
        by: item.decidedBy, at: item.decidedAt, approvalId: item.id,
      });
    } catch (err) {
      result = { applied: false, reason: `could not apply: ${err && err.message ? err.message : 'error'}` };
    }
  }
  const planApply = { applied: result.applied === true, reason: result.reason || null, at: new Date().toISOString() };
  item.planApply = planApply;
  return planApply;
}

// Find the one pending approval that already mirrors a T3 question for this
// worker or thread, so two sweeps racing never file a duplicate.
function findPendingT3Mirror(list, { agentId, threadId } = {}) {
  return (Array.isArray(list) ? list : []).find((a) => a
    && a.status === 'pending'
    && a.context
    && a.context.kind === 't3-question'
    && (a.agentId === agentId || (threadId && a.context.threadId === threadId))) || null;
}

// Create at most one mirror for a blocked T3 question. Returns the existing row
// with `created: false` when the worker or thread already has a pending mirror.
function createT3Approval(input = {}, options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const agentId = String(input.agentId || '');
  const threadId = (input.context && input.context.threadId) || input.threadId || null;
  const result = state.withFileLock(approvalsFile(options), () => {
    const list = expireStaleApprovals(now, options);
    const existing = findPendingT3Mirror(list, { agentId, threadId });
    if (existing) return { approval: existing, created: false };
    const item = buildApproval(input, now);
    list.push(item);
    saveApprovals(list, options);
    return { approval: item, created: true };
  });
  if (result.created) approvalBus.emit('created', result.approval);
  return result;
}

// Patch mutable display fields (used by the Chicken-Grill bridge to attach a
// grill session and, once cooked, a spec path).
function updateApproval(id, patch = {}, options = {}) {
  return state.withFileLock(approvalsFile(options), () => {
  const list = loadApprovals(options);
  const index = list.findIndex((a) => a.id === id);
  if (index < 0) {
    const err = new Error(`Approval not found: ${id}`);
    err.statusCode = 404;
    throw err;
  }
  const allowed = ['grillSessionId', 'grillSpecPath', 'grillCallbackSecret', 'grillStatus', 'context'];
  for (const key of allowed) {
    if (Object.prototype.hasOwnProperty.call(patch, key)) {
      list[index][key] = patch[key];
    }
  }
  saveApprovals(list, options);
  return list[index];
  });
}

// Resolve an issued token entry by label. A CLI token caller has no raw token
// to hash, so it names the label it is using and the stored role is the
// authority. Unknown labels return null.
function findTokenLabel(label, options = {}) {
  const name = String(label || '');
  if (!name) return null;
  const raw = readJsonFile(tokensFile(options), null);
  const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.tokens) ? raw.tokens : []);
  const entry = list.find((t) => t && t.label === name);
  if (!entry) return null;
  return {
    label: name,
    role: entry.role === 'resident-operator' ? 'resident-operator' : 'worker',
    hostScope: entry.hostScope === 'mac' ? 'mac' : entry.hostScope === 'ovh' ? 'ovh' : null,
  };
}

// A big-decision, a routine approval off the primary host, and any risk class
// this file does not know all need a human passkey session. A row without a
// host was created on the primary host (createApproval defaults it to ovh).
function requiresHumanSession(item) {
  if (!item || item.riskClass !== 'routine') return true;
  return String(item.host || 'ovh').toLowerCase() !== 'ovh';
}

// What a passkey caller actually proved. Only the exact dashboard marker is a
// session; anything else, including nothing, is an unverified claim.
function resolvePasskeyAuth(actorAuth) {
  const value = actorAuth == null ? '' : String(actorAuth);
  return value === PASSKEY_SESSION ? PASSKEY_SESSION : (value || PASSKEY_UNVERIFIED);
}

// Resolve whether a caller may decide this approval.
function assertAuthority(item, { authType, actor, actorRole, actorHostScope, actorAuth }) {
  const type = String(authType || '');
  if (!VALID_AUTH_TYPES.has(type)) {
    const err = new Error(`unsupported authType: ${type || '(none)'}`);
    err.statusCode = 403;
    throw err;
  }
  if (type === 'passkey') {
    const proved = resolvePasskeyAuth(actorAuth);
    if (requiresHumanSession(item) && proved !== PASSKEY_SESSION) {
      const what = item.riskClass === 'routine'
        ? `routine approvals on host=${item.host}`
        : `${item.riskClass} approvals`;
      const err = new Error(
        `${what} require a human passkey session from the dashboard; a ${proved} claim is not one`
      );
      err.statusCode = 403;
      throw err;
    }
    return;
  }
  // Token authority from here down.
  // Any class other than routine, including one this file does not know.
  if (item.riskClass !== 'routine') {
    const err = new Error(`${item.riskClass} approvals require human passkey session`);
    err.statusCode = 403;
    throw err;
  }
  const normalizedActor = String(actor || '').toLowerCase();
  // The role wins when a caller states one (the dashboard always does), so a
  // token labelled "hermita" is not automatically resident. Without a role, the
  // legacy CLI name still works.
  const isResidentOperator = String(actorRole || '') === 'resident-operator'
    || (actorRole == null && normalizedActor === 'hermita');
  if (item.host !== 'ovh') {
    const err = new Error(`routine approvals on host=${item.host} require human passkey session`);
    err.statusCode = 403;
    throw err;
  }
  if (!isResidentOperator) {
    const err = new Error('token approval requires a resident-operator token');
    err.statusCode = 403;
    throw err;
  }
  if (actorHostScope && actorHostScope !== item.host) {
    const err = new Error(`token host scope ${actorHostScope} cannot decide a ${item.host} approval`);
    err.statusCode = 403;
    throw err;
  }
}

function decideApproval({
  id,
  decision,
  actor,
  authType,
  actorRole,
  actorHostScope,
  actorAuth,
  note,
  grillSpecPath,
  auto,
  now,
  options = {},
  deps = {},
} = {}) {
  if (!VALID_DECISIONS.has(decision)) {
    const err = new Error('decision must be approved or denied');
    err.statusCode = 400;
    throw err;
  }
  const at = Number.isFinite(now) ? now : Date.now();
  const item = state.withFileLock(approvalsFile(options), () => {
    const list = expireStaleApprovals(at, options, deps);
    const found = list.find((a) => a.id === id);
    if (!found) {
      const err = new Error(`Approval not found: ${id}`);
      err.statusCode = 404;
      throw err;
    }
    if (found.status !== 'pending') {
      const err = new Error(`Approval ${id} is already ${found.status}`);
      err.statusCode = 409;
      throw err;
    }

    assertAuthority(found, { authType, actor, actorRole, actorHostScope, actorAuth });

    found.status = decision;
    found.decidedAt = new Date(at).toISOString();
    found.decidedBy = String(
      actor || (authType === 'passkey' ? 'operator-passkey' : 'unknown')
    );
    // Keep the claimed authority on the object and in the log. A CLI passkey
    // claim is an assertion, not a verified WebAuthn session, so it is named,
    // and a passkey call that names nothing is recorded as unverified.
    found.authType = String(authType);
    found.actorAuth = authType === 'passkey'
      ? resolvePasskeyAuth(actorAuth)
      : String(actorAuth || 'token');
    found.actorHostScope = actorHostScope ? String(actorHostScope) : null;
    found.decisionNote = note ? String(note) : null;
    if (grillSpecPath) found.grillSpecPath = String(grillSpecPath);
    if (auto === true) found.auto = true;
    // A plan approval writes its block now, saved with the decision.
    applyPlanDecision(found, deps);
    saveApprovals(list, options);
    return found;
  });
  const logEntry = { event: 'decision', ...item };
  if (auto === true) logEntry.auto = true;
  appendDecisionLog(logEntry, options);
  approvalBus.emit(`decided:${item.id}`, item);

  maybeResumeAfterDecision(item, { options, deps });
  return item;
}

// Close a pending approval because the question it mirrors was answered in T3
// itself. No worker resume: the thread is already unblocked. This is the
// daemon's reconciliation path, so it records an audit entry like a decision.
function markApprovalAnswered(id, { decidedBy = 't3', note, now } = {}, options = {}) {
  return state.withFileLock(approvalsFile(options), () => {
  const at = Number.isFinite(now) ? now : Date.now();
  const list = loadApprovals(options);
  const item = list.find((a) => a.id === id);
  if (!item) {
    const err = new Error(`Approval not found: ${id}`);
    err.statusCode = 404;
    throw err;
  }
  if (item.status !== 'pending') return item;
  item.status = 'answered';
  item.decidedAt = new Date(at).toISOString();
  item.decidedBy = String(decidedBy || 't3');
  item.decisionNote = note ? String(note) : null;
  saveApprovals(list, options);
  appendDecisionLog({ event: 'decision', ...item }, options);
  approvalBus.emit(`decided:${item.id}`, item);
  return item;
  });
}

// If the worker behind this approval is hibernated, wake it up. Best-effort:
// a resume failure must never undo or block the recorded decision.
function maybeResumeAfterDecision(item, { options = {}, deps = {} } = {}) {
  // A plan request has no worker behind it: the decision is applied to the
  // tasks file, and nothing resumes.
  if (isPlanApproval(item)) return null;
  let worker = null;
  try {
    worker = findWorkerForApproval(item, options);
  } catch {
    worker = null;
  }
  const forced = Boolean(deps.forceResume);
  // A mirrored T3 question always needs the answer sent into the thread, even
  // if the row somehow is not marked hibernated. A row the daemon noticed dying
  // while hibernated is `failed`, but the pending decision must still revive it.
  const awaiting = Boolean(worker && (worker.hibernated === true
    || (worker.state === 'failed' && worker.pendingApprovalId === item.id)));
  if (!forced && !isT3Question(item) && !awaiting) return null;
  const promise = resumeHibernatedWorker(item, { options, deps, worker });
  pendingResumes.set(item.id, promise);
  promise.catch(() => {}).finally(() => pendingResumes.delete(item.id));
  return promise;
}

// --- worker registry patching ---------------------------------------------

// Registry records may be a bare array or a { workers: [...] } object; preserve
// whichever container the file already used and never touch unknown fields.
function readRegistryDoc(options = {}) {
  const file = registryFile(options);
  const doc = readJsonFile(file, null);
  if (Array.isArray(doc)) return { file, workers: doc, container: 'array', extra: {} };
  if (doc && Array.isArray(doc.workers)) {
    const extra = { ...doc };
    delete extra.workers;
    return { file, workers: doc.workers, container: 'object', extra };
  }
  return {
    file,
    workers: [],
    container: 'object',
    extra: doc && isPlainObject(doc) ? doc : {},
  };
}

function writeRegistryDoc({ file, workers, container, extra }) {
  const doc = container === 'array' ? workers : { ...extra, workers };
  writeAtomic(file, JSON.stringify(doc, null, 2) + '\n');
}

function patchWorker(workerId, patch, options = {}) {
  const doc = readRegistryDoc(options);
  return state.withFileLock(doc.file, () => {
    const index = doc.workers.findIndex((w) => w && w.id === workerId);
    if (index < 0) return null;
    const next = { ...doc.workers[index], ...patch };
    doc.workers[index] = next;
    writeRegistryDoc(doc);
    return next;
  });
}

function findWorkerForApproval(approval, options = {}) {
  if (!approval) return null;
  const doc = readRegistryDoc(options);
  const byPending = doc.workers.find((w) => w && w.pendingApprovalId === approval.id);
  if (byPending) return byPending;
  return doc.workers.find((w) => w && w.id === approval.agentId) || null;
}

// Mark a worker as parked on an approval. Called by `request` (waiting-approval)
// and again by `wait` with hibernated true once the 60s poll is exhausted.
function markWorkerWaitingApproval(workerId, approval, options = {}) {
  return state.withFileLock(registryFile(options), () => {
  const id = String(workerId || (approval && approval.agentId) || '');
  if (!id) return { ok: false, error: 'worker id is required' };
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const when = new Date(now).toISOString();
  const doc = readRegistryDoc(options);
  const index = doc.workers.findIndex((w) => w && w.id === id);
  const patch = {
    state: 'waiting-approval',
    hibernated: options.hibernated === true,
    rssKb: options.hibernated === true ? 0 : null,
    pendingApprovalId: approval ? approval.id : null,
    updatedAt: when,
    lastHeartbeat: when,
  };
  let worker;
  if (index >= 0) {
    worker = { ...doc.workers[index], ...patch };
    doc.workers[index] = worker;
  } else {
    worker = {
      id,
      owner: approval ? approval.owner : null,
      host: approval ? approval.host : null,
      task: approval ? approval.action : null,
      session: null,
      kind: null,
      pid: null,
      command: approval ? approval.command.join(' ') : null,
      cwd: approval ? approval.cwd : null,
      state: 'waiting-approval',
      mode: 'headless',
      hibernated: options.hibernated === true,
      rssKb: options.hibernated === true ? 0 : null,
      pendingApprovalId: approval ? approval.id : null,
      startedAt: when,
      lastHeartbeat: when,
      updatedAt: when,
      source: 'reported',
    };
    doc.workers.push(worker);
  }
  writeRegistryDoc(doc);
  return { ok: true, worker };
  });
}

function buildResumeTask(approval) {
  // A T3 native question is resumed by a thread send, so the whole message is
  // the operator's answer. Keep it short and literal: the thread is blocked on
  // its own question, not on a Roostr approval.
  if (isT3Question(approval)) {
    if (approval.status === 'approved') {
      return approval.decisionNote ? String(approval.decisionNote) : 'approved, continue';
    }
    return approval.decisionNote ? `denied: ${approval.decisionNote}` : 'denied';
  }
  const lines = [
    `Approval ${approval.id} for "${approval.action}" was ${approval.status} by ${approval.decidedBy}.`,
  ];
  if (approval.decisionNote) lines.push(`Operator note: ${approval.decisionNote}`);
  if (approval.grillSpecPath) {
    lines.push(`Cooked Chicken-Grill spec: ${approval.grillSpecPath}`);
    lines.push('Follow the spec above; it overrides the original action.');
  }
  lines.push('Continue your task with this decision applied.');
  return lines.join('\n');
}

// A mirrored native T3 question (as opposed to a Roostr-filed approval).
function isT3Question(approval) {
  if (!approval) return false;
  return approval.action === 'answer T3 question'
    || Boolean(approval.context && approval.context.kind === 't3-question');
}

function resumeDelay(deps = {}) {
  return deps.delay || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
}

function storedPidAlive(pid, deps = {}) {
  const alive = deps.processAlive || ((target) => {
    try {
      process.kill(Number(target), 0);
      return true;
    } catch (err) {
      return Boolean(err && err.code === 'EPERM');
    }
  });
  return Boolean(alive(pid));
}

// Stop the process the hibernated row still points at, so the resume cannot
// fork a second client on the same session. Bounded to RESUME_SIGNAL_WAIT_MS;
// a pid that refuses to leave is reported, not fatal.
async function stopStoredPid(worker, deps = {}) {
  const pid = worker && Number.isInteger(Number(worker.pid)) ? Number(worker.pid) : null;
  if (!pid || !storedPidAlive(pid, deps)) return { signalled: false, exited: true };
  const kill = deps.kill || process.kill.bind(process);
  try {
    kill(pid, 'SIGTERM');
  } catch {
    return { signalled: false, exited: false };
  }
  const wait = resumeDelay(deps);
  const clock = deps.now || Date.now;
  const deadline = clock() + RESUME_SIGNAL_WAIT_MS;
  while (clock() < deadline) {
    await wait(100);
    if (!storedPidAlive(pid, deps)) return { signalled: true, exited: true };
  }
  return { signalled: true, exited: false };
}

function resumeSpawnOpts(approval, w, task, options = {}) {
  return {
    id: approval.agentId,
    // The resumed process is the same run, so it keeps the run id it was
    // spawned with (and the registry row keeps it too).
    runId: (w && w.runId) || null,
    kind: (w && w.kind) || (isT3Question(approval) ? 't3' : 'opencode'),
    session: (w && w.session) || (approval.context && approval.context.threadId) || null,
    task,
    cwd: (w && w.cwd) || approval.cwd,
    host: (w && w.host) || approval.host,
    owner: (w && w.owner) || approval.owner,
    model: (w && w.model) || null,
    effort: (w && w.effort) || null,
    placement: (w && w.placement) || 'ovh',
    placementReason: (w && w.placementReason) || null,
    // A hibernated worker was admitted once; waking it must not wait on load.
    ungoverned: true,
    ...(w && w.remoteHost ? { remote: { sshHost: w.remoteHost } } : {}),
    registryFile: registryFile(options),
    logsDir: logsDir(options),
  };
}

// Wake a hibernated worker from its stored session id. Prefers a
// runner.resumeAfterApproval hook when present; otherwise falls back to the
// public runner.spawnHeadless API.
async function resumeHibernatedWorker(approval, { options = {}, deps = {}, worker = null } = {}) {
  const w = worker || findWorkerForApproval(approval, options);
  const task = buildResumeTask(approval);
  const resumeFn = deps.resumeAfterApproval
    || (runner && typeof runner.resumeAfterApproval === 'function' ? runner.resumeAfterApproval : null);
  const oldPid = w && Number.isInteger(Number(w.pid)) ? Number(w.pid) : null;
  const stopped = await stopStoredPid(w, deps);
  const warnings = [];
  if (oldPid && stopped.signalled && !stopped.exited) {
    warnings.push(`old pid ${oldPid} was still alive after ${RESUME_SIGNAL_WAIT_MS}ms`);
  }

  let out;
  if (typeof resumeFn === 'function') {
    try {
      out = await resumeFn(w, approval, { task });
    } catch (err) {
      out = { error: (err && err.message) || String(err) };
    }
  } else {
    const spawnFn = deps.spawnHeadless || (runner && runner.spawnHeadless);
    if (typeof spawnFn !== 'function') {
      out = { error: 'no headless runner available to resume the worker' };
    } else {
      try {
        out = await spawnFn(resumeSpawnOpts(approval, w, task, options), deps.spawnDeps || {});
      } catch (err) {
        out = { error: (err && err.message) || String(err) };
      }
    }
  }

  // One retry after a short pause, so a transient spawn error is not a parked
  // worker forever. A second failure marks the row failed with the reason.
  if (!out || out.error) {
    await resumeDelay(deps)(Number.isFinite(deps.resumeRetryMs) ? deps.resumeRetryMs : RESUME_RETRY_MS);
    out = await spawnFnRetry(resumeFn, deps, w, approval, task, options);
  }

  if (!out || out.error) {
    const error = (out && out.error) || 'resume failed';
    try {
      patchWorker(approval.agentId, {
        state: 'failed',
        hibernated: false,
        pendingApprovalId: null,
        resumeError: String(error),
        rssKb: null,
        updatedAt: new Date().toISOString(),
        lastHeartbeat: new Date().toISOString(),
      }, options);
    } catch {
      // The failure is still returned to the caller.
    }
    return { ok: false, error };
  }

  // A denied T3 question ends the thread only when T3 reports it stopped.
  // Otherwise the agent got the "denied: ..." send and keeps working.
  let nextState = 'working';
  if (isT3Question(approval) && approval.status === 'denied') {
    const statusFn = deps.threadStatus
      || (t3 && typeof t3.threadStatus === 'function' ? t3.threadStatus : null);
    const threadId = (w && w.session) || approval.context && approval.context.threadId;
    if (typeof statusFn === 'function' && threadId) {
      try {
        const st = await statusFn(threadId, deps.threadStatusOpts || {});
        if (st && st.status === 'stopped') nextState = 'failed';
      } catch {
        // The send already happened; an unreadable status is not fatal.
      }
    }
  }

  const newPid = Number.isFinite(out.pid) ? out.pid : null;
  if (oldPid && newPid === oldPid) {
    warnings.push(`resume reused pid ${oldPid}; the old client may still hold the session`);
  }
  if (warnings.length) {
    const warn = deps.warn || ((message) => {
      try { process.stderr.write(`roostr approval: ${message}\n`); } catch { /* closed */ }
    });
    for (const message of warnings) {
      try { warn(message); } catch { /* warning is advisory */ }
    }
  }

  // Un-hibernate the worker and point it at the freshly spawned pid.
  try {
    const when = new Date().toISOString();
    patchWorker(approval.agentId, {
      state: nextState,
      hibernated: false,
      pendingApprovalId: null,
      pid: newPid,
      rssKb: null,
      resumeError: null,
      resumedAt: when,
      resumeWarning: warnings.length ? warnings.join('; ') : null,
      updatedAt: when,
      lastHeartbeat: when,
    }, options);
  } catch {
    // The resume itself succeeded; a registry patch failure is not fatal.
  }

  return { ok: true, id: out.id || approval.agentId, pid: out.pid || null, task, warnings };
}

// The single retry body, kept separate so both resume strategies are retried
// the same way.
async function spawnFnRetry(resumeFn, deps, w, approval, task, options) {
  if (typeof resumeFn === 'function') {
    try {
      return await resumeFn(w, approval, { task });
    } catch (err) {
      return { error: (err && err.message) || String(err) };
    }
  }
  const spawnFn = deps.spawnHeadless || (runner && runner.spawnHeadless);
  if (typeof spawnFn !== 'function') return { error: 'no headless runner available to resume the worker' };
  try {
    return await spawnFn(resumeSpawnOpts(approval, w, task, options), deps.spawnDeps || {});
  } catch (err) {
    return { error: (err && err.message) || String(err) };
  }
}

// --- waiting ---------------------------------------------------------------

// In-process wait (used by the dashboard long-poll): resolve on the next
// decision event for this id, on a file change if another process decides, or
// when the timeout elapses (returning the still-pending approval).
function waitForApproval(id, timeoutMs = DEFAULT_WAIT_MS, options = {}) {
  return new Promise((resolve) => {
    const list = expireStaleApprovals(Date.now(), options);
    const existing = list.find((a) => a.id === id);
    if (!existing || existing.status !== 'pending') {
      return resolve(existing || null);
    }

    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(poller);
      approvalBus.removeListener(`decided:${id}`, onDecide);
      resolve(value);
    };

    function onDecide(updated) {
      finish(updated);
    }

    const poller = setInterval(() => {
      const current = expireStaleApprovals(Date.now(), options).find((a) => a.id === id);
      if (current && current.status !== 'pending') finish(current);
    }, Math.max(250, Math.min(1000, timeoutMs)));

    const timer = setTimeout(() => {
      const current = expireStaleApprovals(Date.now(), options).find((a) => a.id === id);
      finish(current || existing);
    }, timeoutMs);

    approvalBus.once(`decided:${id}`, onDecide);
  });
}

// Cross-process wait (used by the CLI): poll the approvals file so a decision
// made by the dashboard or another CLI is observed. Returns the approval once
// it is no longer pending, or the still-pending approval at the deadline.
//
// The budget is measured on the monotonic clock, so a wall-clock step (an NTP
// correction, a container clock jump) can neither end the wait early and report
// a pending approval as final nor stretch a 60s poll into minutes. `onPoll` is
// called with the approval after every read (null when the id is gone), which
// lets a caller act only once the cross-process wait is actually live instead
// of racing it with a sleep.
function waitForApprovalFile(id, {
  timeoutMs = DEFAULT_WAIT_MS,
  pollMs = 1000,
  options = {},
  onPoll,
} = {}) {
  return new Promise((resolve) => {
    const budgetMs = Number.isFinite(Number(timeoutMs)) ? Math.max(0, Number(timeoutMs)) : DEFAULT_WAIT_MS;
    const deadline = process.hrtime.bigint() + BigInt(Math.round(budgetMs * 1e6));
    const interval = Math.max(20, Number(pollMs) || 1000);
    const report = typeof onPoll === 'function' ? onPoll : null;

    const check = () => {
      const current = expireStaleApprovals(Date.now(), options).find((a) => a.id === id);
      if (report) {
        // A caller's watcher is observability only; it must never break the wait.
        try { report(current); } catch { /* ignore */ }
      }
      if (!current) {
        clearInterval(timer);
        return resolve(null);
      }
      if (current.status !== 'pending' || process.hrtime.bigint() >= deadline) {
        clearInterval(timer);
        return resolve(current);
      }
      return null;
    };

    const timer = setInterval(check, interval);
    check();
  });
}

// --- CLI -------------------------------------------------------------------

const USAGE = [
  'usage: roostr approval request --agent <id> --action <text> [--risk routine|big-decision] [--host ovh|mac]',
  '       [--command <cmd>] [--argv <json-array>] [--cwd <dir>] [--context <text>] [--owner <name>] [--ttl-ms <n>] [--json]',
  '       roostr approval wait <id> [--timeout-sec 60] [--worker <id>] [--poll-ms 1000] [--json]',
  '       roostr approval decide <id> --decision approved|denied --auth passkey|token',
  '       [--actor <name>] [--role resident-operator] [--token-label <label>] [--host-scope ovh|mac] [--note <text>] [--grill-spec <path>] [--json]',
  '       roostr approval list [--status pending|all] [--json]',
  '       roostr approval policy list [--json]',
  '       roostr approval policy add <match> [--prefix] [--allow-denylisted]',
  '       roostr approval policy remove <id>',
  '       roostr approval policy enable|disable <id>',
].join('\n');

function parseFlags(argv) {
  const flags = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') { flags.json = true; continue; }
    if (a === '-h' || a === '--help') { flags.help = true; continue; }
    if (a.startsWith('--')) {
      let key;
      let val;
      const eq = a.indexOf('=');
      if (eq > 0) {
        key = a.slice(2, eq);
        val = a.slice(eq + 1);
      } else {
        key = a.slice(2);
        val = argv[i + 1];
        if (val === undefined || val.startsWith('--')) return { error: `${a} needs a value` };
        i++;
      }
      flags[key] = val;
      continue;
    }
    flags._.push(a);
  }
  return flags;
}

// `--argv` accepts a JSON array of tokens or a whitespace-separated string.
// The parsed argv is what the policy treats as the proof of what runs.
function parseArgvFlag(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const text = String(raw).trim();
  if (text.startsWith('[')) {
    try {
      const parsed = JSON.parse(text);
      if (Array.isArray(parsed)) return parsed.map(String);
    } catch {
      // Not JSON, fall through to a whitespace split.
    }
  }
  return text.split(/\s+/).filter(Boolean);
}

function sortApprovals(list) {
  const rank = (a) => (a.riskClass === 'big-decision' ? 0 : 1);
  return list.slice().sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    const ta = Date.parse(a.requestedAt || '') || 0;
    const tb = Date.parse(b.requestedAt || '') || 0;
    if (ta !== tb) return ta - tb;
    return String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0;
  });
}

function printApprovalLine(a) {
  return [
    a.id,
    `risk=${a.riskClass}`,
    `host=${a.host}`,
    `status=${a.status}`,
    `agent=${a.agentId}`,
    `action=${a.action}`,
  ].join(' ');
}

function parseOptions(deps) {
  if (deps.dir) return { dir: deps.dir };
  if (deps.env) return { env: deps.env };
  return {};
}

async function cmdRequest(args, deps, out, err) {
  const flags = parseFlags(args);
  if (flags.error) { err.write(`roostr approval: ${flags.error}\n`); return 2; }
  if (flags.help) { out.write(`${USAGE}\n`); return 0; }
  const options = { ...parseOptions(deps) };
  try {
    const approval = createApproval({
      agentId: flags.agent || flags['agent-id'],
      action: flags.action,
      owner: flags.owner,
      host: flags.host,
      riskClass: flags.risk || flags['risk-class'],
      command: flags.command,
      argv: parseArgvFlag(flags.argv),
      cwd: flags.cwd,
      context: flags.context,
      ttlMs: flags['ttl-ms'],
    }, options);
    // The policy may clear it before any human sees it. A policy failure must
    // never block the real request, so it is entirely best-effort.
    let result = approval;
    let auto = null;
    try {
      const verdict = approvePolicy.evaluate(approval, options);
      if (verdict.matched) {
        // The note says whether the match was on the argv that runs or only on
        // the command text, so the audit trail never overstates the proof.
        const basis = verdict.basis === 'argv'
          ? 'argv'
          : 'command text (argv not established)';
        auto = decideApproval({
          id: approval.id,
          decision: 'approved',
          actor: `policy:${verdict.rule.id}`,
          authType: 'token',
          actorAuth: 'policy',
          actorRole: 'resident-operator',
          note: `auto-approved by policy ${verdict.rule.id} on ${basis}`,
          auto: true,
          options,
        });
        approvePolicy.bumpStat(verdict.rule.id, 'approved', options);
        result = auto;
      }
    } catch {
      auto = null;
    }
    // Only a request still waiting on a human parks the worker.
    if (!auto) markWorkerWaitingApproval(approval.agentId, approval, { ...options, hibernated: false });
    if (flags.json) out.write(`${JSON.stringify(result, null, 2)}\n`);
    else out.write(`${approval.id}\n`);
    return 0;
  } catch (e) {
    err.write(`roostr approval request: ${e.message}\n`);
    return e.statusCode === 400 ? 2 : 1;
  }
}

async function cmdWait(args, deps, out, err) {
  const flags = parseFlags(args);
  if (flags.error) { err.write(`roostr approval: ${flags.error}\n`); return 2; }
  if (flags.help) { out.write(`${USAGE}\n`); return 0; }
  const id = flags._[0];
  if (!id) { err.write(`roostr approval wait: <id> is required\n${USAGE}\n`); return 2; }
  const options = { ...parseOptions(deps) };
  const timeoutSec = Number(flags['timeout-sec']);
  const timeoutMs = Number.isFinite(timeoutSec) && timeoutSec >= 0 ? timeoutSec * 1000 : DEFAULT_WAIT_MS;
  const pollMs = Number(flags['poll-ms']) > 0 ? Number(flags['poll-ms']) : 1000;

  let item = getApproval(id, options);
  if (!item) { err.write(`roostr approval wait: unknown approval ${id}\n`); return 1; }

  const hibernate = () => {
    const workerId = flags.worker || item.agentId;
    markWorkerWaitingApproval(workerId, item, { ...options, hibernated: true });
    if (flags.json) {
      out.write(`${JSON.stringify({ hibernated: true, id: item.id, worker: workerId }, null, 2)}\n`);
    } else {
      out.write(`HIBERNATED_FOR_APPROVAL ${item.id}\n`);
    }
    return 0;
  };

  // A plan request has no worker to park: poll, then report. Exit 0 only when
  // it was approved and the block was written into the tasks file.
  if (isPlanApproval(item)) {
    const waitPlan = deps.waitForApprovalFile || waitForApprovalFile;
    item = await waitPlan(id, { timeoutMs, pollMs, options }) || item;
    if (item.status === 'pending') {
      if (flags.json) out.write(`${JSON.stringify({ pending: true, id: item.id }, null, 2)}\n`);
      else out.write(`PENDING ${item.id}: approve or deny it in the dashboard, then wait again\n`);
      return 3;
    }
    if (flags.json) out.write(`${JSON.stringify(item, null, 2)}\n`);
    else out.write(`${item.status} ${item.id}${item.planApply ? ` (plan ${item.planApply.applied ? 'approval written' : `not written: ${item.planApply.reason}`})` : ''}\n`);
    return item.status === 'approved' && item.planApply && item.planApply.applied ? 0 : 2;
  }

  // A big-decision never fast-polls: the heavy process exits immediately.
  if (item.riskClass === 'big-decision') return hibernate();

  const waiter = deps.waitForApprovalFile || waitForApprovalFile;
  item = await waiter(id, { timeoutMs, pollMs, options }) || item;
  if (item.status !== 'pending') {
    if (flags.json) out.write(`${JSON.stringify(item, null, 2)}\n`);
    else out.write(`${JSON.stringify(item)}\n`);
    return item.status === 'approved' ? 0 : 2;
  }
  return hibernate();
}

async function cmdDecide(args, deps, out, err) {
  const flags = parseFlags(args);
  if (flags.error) { err.write(`roostr approval: ${flags.error}\n`); return 2; }
  if (flags.help) { out.write(`${USAGE}\n`); return 0; }
  const id = flags._[0];
  if (!id) { err.write(`roostr approval decide: <id> is required\n${USAGE}\n`); return 2; }
  const options = { ...parseOptions(deps) };
  const decideFn = deps.decideApproval || decideApproval;
  // No default: whichever authority the caller claims is written to the audit
  // log, so an unnamed `passkey` can no longer look like a real human session.
  const authType = flags.auth;
  if (!authType) {
    err.write('roostr approval decide: --auth passkey|token is required\n');
    return 2;
  }
  if (authType !== 'passkey' && authType !== 'token') {
    err.write(`roostr approval decide: --auth must be passkey or token (got ${authType})\n`);
    return 2;
  }
  const actorAuth = authType === 'passkey' ? 'cli-passkey' : 'cli-token';
  try {
    let actor = flags.actor;
    let actorRole = flags.role;
    let actorHostScope = flags['host-scope'];
    const tokenLabel = flags['token-label'];
    if (authType === 'passkey') {
      if (!actor) {
        err.write('roostr approval decide: --auth passkey requires --actor <name>\n');
        return 2;
      }
    } else {
      // A token caller must state a role or name the token label it holds; the
      // legacy `--actor hermita` name alone is no longer proof of residency.
      if (tokenLabel) {
        const entry = findTokenLabel(tokenLabel, options);
        if (!entry) {
          const err = new Error(`unknown token label: ${tokenLabel}`);
          err.statusCode = 403;
          throw err;
        }
        if (!actorRole) {
          actorRole = entry.role;
          if (!actorHostScope) actorHostScope = entry.hostScope;
        }
        if (!actor) actor = entry.label;
      }
      if (actorRole && actorRole !== 'resident-operator') {
        const err = new Error(
          `token role ${actorRole} cannot decide; use --role resident-operator or a resident token label`
        );
        err.statusCode = 403;
        throw err;
      }
      if (!actor) actor = actorRole || null;
      if (!actorRole) {
        const existing = getApproval(id, options);
        // Only a routine ovh approval can be decided by a token at all, so only
        // there is the missing role the actual reason. Mac and big-decision
        // approvals let assertAuthority report the passkey requirement.
        if (existing && existing.riskClass === 'routine' && existing.host === 'ovh') {
          const err = new Error(
            'token auth requires --role resident-operator or --token-label <label>'
          );
          err.statusCode = 403;
          throw err;
        }
      }
    }
    const item = decideFn({
      id,
      decision: flags.decision,
      actor,
      authType,
      actorRole,
      actorHostScope,
      actorAuth,
      note: flags.note,
      grillSpecPath: flags['grill-spec'],
      options,
      deps,
    });
    const pending = pendingResumes.get(id);
    if (pending) await pending.catch(() => {});
    if (flags.json) out.write(`${JSON.stringify(item, null, 2)}\n`);
    else out.write(`${item.id} ${item.status} by ${item.decidedBy}\n`);
    return 0;
  } catch (e) {
    err.write(`roostr approval decide: ${e.message}\n`);
    return e.statusCode ? 2 : 1;
  }
}

async function cmdList(args, deps, out, err) {
  const flags = parseFlags(args);
  if (flags.error) { err.write(`roostr approval: ${flags.error}\n`); return 2; }
  if (flags.help) { out.write(`${USAGE}\n`); return 0; }
  const options = { ...parseOptions(deps) };
  const status = flags.status === 'pending' ? 'pending' : 'all';
  expireStaleApprovals(Date.now(), options);
  let items = loadApprovals(options);
  if (status === 'pending') items = items.filter((a) => a.status === 'pending');
  items = sortApprovals(items);
  const decisions = readDecisionLog(50, options);
  if (flags.json) {
    out.write(`${JSON.stringify({ approvals: items, decisions }, null, 2)}\n`);
    return 0;
  }
  if (items.length === 0) out.write('no approvals\n');
  else out.write(items.map(printApprovalLine).join('\n') + '\n');
  return 0;
}

// Every spawn path marks its child with ROOSTR_WORKER=1. A marked process may
// ask for a decision (request, wait) but never make one or widen the routine
// policy. This is a guardrail against a worker deciding for itself by
// accident, not a sandbox: a worker running as the same user can unset the
// variable or edit the state files directly.
function isWorkerEnv(env) {
  return Boolean(env && env.ROOSTR_WORKER);
}

function refuseWorker(what, err) {
  err.write(`roostr ${what}: refused inside a worker (ROOSTR_WORKER is set); a person must run it\n`);
  return 4;
}

async function main(argv = [], deps = {}) {
  const out = deps.stdout || process.stdout;
  const err = deps.stderr || process.stderr;
  const args = Array.isArray(argv) ? argv : [];
  const sub = args[0] && !args[0].startsWith('-') ? args[0] : 'list';
  const rest = sub === 'list' ? args : args.slice(1);
  const worker = isWorkerEnv(deps.env || process.env);
  if (sub === 'request') return cmdRequest(rest, deps, out, err);
  if (sub === 'wait') return cmdWait(rest, deps, out, err);
  if (sub === 'decide') {
    if (worker) return refuseWorker('approval decide', err);
    return cmdDecide(rest, deps, out, err);
  }
  if (sub === 'list') return cmdList(rest, deps, out, err);
  if (sub === 'policy') {
    // `add` and `enable` widen what clears without a human; `list`, `remove`
    // and `disable` only read or narrow it.
    const policySub = rest[0] && !rest[0].startsWith('-') ? rest[0] : 'list';
    if (worker && (policySub === 'add' || policySub === 'enable')) {
      return refuseWorker(`approval policy ${policySub}`, err);
    }
    return approvePolicy.main(rest, deps);
  }
  err.write(`roostr approval: unknown subcommand ${sub}\n${USAGE}\n`);
  return 2;
}

module.exports = {
  DEFAULT_TTL_MS,
  DEFAULT_WAIT_MS,
  VALID_RISK_CLASSES,
  VALID_STATUSES,
  approvalBus,
  pendingResumes,
  approvalsFile,
  decisionsFile,
  registryFile,
  tokensFile,
  loadApprovals,
  saveApprovals,
  appendDecisionLog,
  readDecisionLog,
  getApproval,
  findTokenLabel,
  expireStaleApprovals,
  createApproval,
  createT3Approval,
  findPendingT3Mirror,
  PLAN_MIN_TTL_MS,
  createPlanApproval,
  findPendingPlan,
  isPlanApproval,
  applyPlanDecision,
  notificationFor,
  updateApproval,
  decideApproval,
  PASSKEY_SESSION,
  requiresHumanSession,
  isWorkerEnv,
  markApprovalAnswered,
  waitForApproval,
  waitForApprovalFile,
  findWorkerForApproval,
  markWorkerWaitingApproval,
  resumeHibernatedWorker,
  buildResumeTask,
  sortApprovals,
  main,
  USAGE,
};

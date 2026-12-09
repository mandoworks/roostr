'use strict';
// `src/daemon.js`: Deterministic plugin daemon for crew-board.
// Replaces the polling LLM stopgap with deterministic code bound to lifecycle events.
//
// D1: Listener core (lifecycle event intake, state tracking, persistence).
// D2: Timer & counter engine (prompt classification, configurable ladder, failure counters).
// D3: Plan executor (mechanical assignment, tier-table configuration, warm panes vs recycles).
// D4: Escalation queue & wake delivery (structured manifests, 12 wake/day cap, circuit breakers).
//
// Privacy line:
// samples store numbers and names, never prompts, transcripts or screens.

const fs = require('fs');
const os = require('os');
const path = require('path');
const state = require('./state');
const stateDir = require('./state-dir');
const recover = require('./recover');
const ledger = require('./ledger');
const crewfile = require('./crewfile');
const webhooks = require('./webhooks');

const LIFECYCLE_STATES = ['working', 'waiting-approval', 'blocked', 'done', 'idle', 'failed', 'unknown'];
const MAX_WAKES_PER_DAY = 12;

// ---- lifecycle webhooks ----------------------------------------------------
//
// Emission is best effort and never awaited on the lifecycle path. A caller can
// inject `options.emit` (sync or async) plus `options.webhookDeps`, and may pass
// an array as `options.webhookPending` to await the deliveries in a test.
let lastBreakerStatus = 'normal';

function emitDaemon(event, input, options = {}) {
  try {
    const emitFn = options.emit
      || (options.webhookDeps && options.webhookDeps.emit)
      || webhooks.emit;
    const deps = options.webhookDeps || {};
    const pending = emitFn(event, input, deps);
    if (Array.isArray(options.webhookPending) && pending && typeof pending.then === 'function') {
      options.webhookPending.push(pending);
    }
    if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    return pending;
  } catch {
    return null;
  }
}

function daemonStateFile() {
  return stateDir.resolvePath('daemon-state.json', ['ROOSTR_DAEMON_STATE', 'CREW_BOARD_DAEMON_STATE'], {
    dirEnvNames: ['ROOSTR_STATE_DIR', 'CREW_BOARD_STATE_DIR'],
  });
}

function escalationsFile() {
  return stateDir.resolvePath('escalations.json', ['ROOSTR_ESCALATIONS', 'CREW_BOARD_ESCALATIONS'], {
    dirEnvNames: ['ROOSTR_STATE_DIR', 'CREW_BOARD_STATE_DIR'],
  });
}

function createInitialState(now = Date.now()) {
  const today = new Date(now).toISOString().slice(0, 10);
  return {
    panes: Object.create(null),
    tasks: Object.create(null),
    counters: {
      commandFailures: Object.create(null),
      testFailures: Object.create(null),
    },
    escalations: [],
    wakes: {
      today,
      perEventCount: 0,
      perDigestCount: 0,
      history: [],
    },
    circuitBreaker: {
      status: 'normal',
      burnRatio: 0,
      poolRemainingRatio: 1.0,
    },
    lastReconciledAt: now,
  };
}

function loadDaemonState(file = daemonStateFile(), now = Date.now()) {
  const data = state.readJson(file);
  if (!data || typeof data !== 'object') return createInitialState(now);
  const today = new Date(now).toISOString().slice(0, 10);
  if (!data.wakes || data.wakes.today !== today) {
    data.wakes = {
      today,
      perEventCount: 0,
      perDigestCount: 0,
      history: [],
    };
  }
  if (!data.panes) data.panes = Object.create(null);
  if (!data.tasks) data.tasks = Object.create(null);
  if (!data.counters) {
    data.counters = { commandFailures: Object.create(null), testFailures: Object.create(null) };
  }
  if (!Array.isArray(data.escalations)) data.escalations = [];
  return data;
}

function saveDaemonState(dState, file = daemonStateFile()) {
  state.writeJson(file, dState);
  return dState;
}

// -----------------------------------------------------------------------------
// D1: Listener Core
// -----------------------------------------------------------------------------

function processEvent(dState, event, options = {}) {
  if (!event || typeof event !== 'object') return { changed: false, state: dState };
  const pane = event.pane;
  const rawStatus = String(event.status || '').toLowerCase();
  const status = LIFECYCLE_STATES.includes(rawStatus) ? rawStatus : 'unknown';
  const at = typeof event.at === 'number' ? event.at : (Date.parse(event.at) || Date.now());

  const prev = dState.panes[pane];
  // Deduplicate exact same event delivery
  if (prev && prev.status === status) {
    return { changed: false, transition: null, state: dState };
  }

  const oldStatus = prev ? prev.status : null;
  dState.panes[pane] = {
    pane,
    status,
    since: at,
    previousStatus: oldStatus,
    promptClass: null,
    lastEventAt: at,
  };

  // Check completion markers against tracked plan tasks
  const plan = options.plan;
  if (plan && Array.isArray(plan.tasks)) {
    for (const t of plan.tasks) {
      if (t.pane === pane || (t.id && pane.includes(t.id))) {
        if (!dState.tasks[t.id]) dState.tasks[t.id] = { id: t.id, status: 'working' };
        if (options.checkMarker) {
          const isDone = options.checkMarker(t);
          if (isDone) {
            dState.tasks[t.id].status = 'done';
            dState.tasks[t.id].doneAt = at;
          }
        }
      }
    }
  }

  dState.lastReconciledAt = Math.max(dState.lastReconciledAt || 0, at);
  saveDaemonState(dState, options.stateFile || daemonStateFile());

  if (pane) {
    const base = {
      worker_id: pane,
      pane_id: pane,
      status,
      at,
      agent: event.agent,
      task: event.task,
      model: event.model,
      effort: event.effort,
      run_id: event.run_id,
    };
    if (status === 'blocked' || status === 'waiting-approval') emitDaemon('worker.blocked', base, options);
    else if (status === 'failed') emitDaemon('worker.failed', base, options);
    else if (status === 'done') emitDaemon('worker.done', base, options);
    else if (status === 'working') emitDaemon('worker.heartbeat', base, options);
    else if (status === 'idle') emitDaemon('desk.idle', base, options);
  }

  return {
    changed: true,
    transition: { pane, from: oldStatus, to: status, at },
    state: dState,
  };
}

function reconcileFromTransitions(dState, transitions = [], options = {}) {
  const sorted = transitions.slice().sort((a, b) => {
    const aMs = typeof a.at === 'number' ? a.at : (Date.parse(a.at) || 0);
    const bMs = typeof b.at === 'number' ? b.at : (Date.parse(b.at) || 0);
    return aMs - bMs;
  });

  let count = 0;
  for (const tr of sorted) {
    const trMs = typeof tr.at === 'number' ? tr.at : (Date.parse(tr.at) || 0);
    const prev = dState.panes[tr.pane];
    if (!prev || trMs > (prev.lastEventAt || 0)) {
      const res = processEvent(dState, tr, options);
      if (res.changed) count++;
    }
  }

  return { state: dState, replayedTransitions: count };
}

// -----------------------------------------------------------------------------
// D2: Timer & Counter Engine
// -----------------------------------------------------------------------------

function classifyPrompt(screenText) {
  const res = recover.classifyScreen(screenText);
  if (res.safe || res.action) {
    return {
      isBlocked: true,
      promptClass: res.action,
      safe: res.safe,
      reason: res.reason,
    };
  }
  return {
    isBlocked: false,
    promptClass: null,
    safe: false,
    reason: res.reason,
  };
}

function recordCommandFailure(dState, paneId, command, errorSig) {
  if (!dState.counters.commandFailures[paneId]) {
    dState.counters.commandFailures[paneId] = { command, errorSig, count: 0, tripped: false };
  }
  const cur = dState.counters.commandFailures[paneId];
  if (cur.command === command && cur.errorSig === errorSig) {
    cur.count++;
  } else {
    cur.command = command;
    cur.errorSig = errorSig;
    cur.count = 1;
    cur.tripped = false;
  }

  if (cur.count === 3 && !cur.tripped) {
    cur.tripped = true;
    return {
      tripped: true,
      counter: 'command_failed_3x',
      signal: 'contamination_detected',
      paneId,
      command,
      errorSig,
    };
  }

  return { tripped: false, count: cur.count };
}

function recordTestFailure(dState, paneId, testSuite, errorSig) {
  if (!dState.counters.testFailures[paneId]) {
    dState.counters.testFailures[paneId] = { testSuite, errorSig, count: 0, tripped: false };
  }
  const cur = dState.counters.testFailures[paneId];
  if (cur.testSuite === testSuite) {
    cur.count++;
  } else {
    cur.testSuite = testSuite;
    cur.errorSig = errorSig;
    cur.count = 1;
    cur.tripped = false;
  }

  if (cur.count === 2 && !cur.tripped) {
    cur.tripped = true;
    return {
      tripped: true,
      counter: 'test_failed_2x',
      signal: 'escalate_eligible',
      paneId,
      testSuite,
      errorSig,
    };
  }

  return { tripped: false, count: cur.count };
}

function checkTimers(dState, now = Date.now(), crewConfig = null) {
  const ladder = (crewConfig && crewConfig.daemon && crewConfig.daemon.ladder) || {};
  const nudgeSec = ladder.nudgeSeconds;
  const recycleSec = ladder.recycleSeconds;
  const escalateSec = ladder.escalateSeconds;

  const signals = [];
  for (const [paneId, p] of Object.entries(dState.panes)) {
    if (p.status !== 'blocked') continue;
    const durSec = (now - p.since) / 1000;

    if (escalateSec && durSec >= escalateSec) {
      signals.push({ paneId, signal: 'escalate_eligible', durationSec: durSec, rung: 'escalate' });
    } else if (recycleSec && durSec >= recycleSec) {
      signals.push({ paneId, signal: 'recycle_eligible', durationSec: durSec, rung: 'recycle' });
    } else if (nudgeSec && durSec >= nudgeSec) {
      signals.push({ paneId, signal: 'nudge_eligible', durationSec: durSec, rung: 'nudge' });
    }
  }

  return signals;
}

function evaluatePane(row = {}, report = {}, history = {}, now = Date.now()) {
  const triggers = [];

  // 1. loop-3x: 3 consecutive identical failing commands
  const cmds = Array.isArray(history.commands) ? history.commands : [];
  let isLoop3x = false;
  if (cmds.length >= 3) {
    const last3 = cmds.slice(-3);
    const firstCmd = last3[0].command || last3[0].hash;
    const allSame = last3.every((c) => (c.command || c.hash) === firstCmd);
    const allFailed = last3.every((c) => c.failed === true || (typeof c.exitCode === 'number' && c.exitCode !== 0) || c.status === 'failed');
    if (allSame && allFailed) isLoop3x = true;
  }
  if (!isLoop3x && (history.commandFailures >= 3 || (report && (report.commandFailures >= 3 || report.consecutiveFailingCommands >= 3)))) {
    isLoop3x = true;
  }
  if (isLoop3x) {
    triggers.push({
      trigger: 'loop-3x',
      action: 'escalate',
      reason: '3 consecutive identical failing commands',
    });
  }

  // 2. stalled-180s: Inactivity timeout (> 180s in working state with zero output delta)
  const status = (row && row.status) || (report && report.status) || null;
  if (status === 'working') {
    const durMs = typeof row.statusFor === 'number'
      ? row.statusFor
      : (now - (row.lastOutputAt || row.since || now));
    const inactivityLimitSec = (history && history.inactivityTimeoutSec) || 180;
    const limitMs = inactivityLimitSec * 1000;
    const zeroDelta = history.outputDelta === 0 || history.terminalUnchanged === true || (row.lastOutputAt && (now - row.lastOutputAt) >= limitMs) || (!history.hasNewOutput && durMs >= limitMs);
    if (durMs >= limitMs && zeroDelta) {
      triggers.push({
        trigger: 'stalled-180s',
        action: 'escalate',
        durationSec: Math.round(durMs / 1000),
        reason: 'inactivity timeout > 180s in working state with zero output delta',
      });
    }
  }

  // 3. blocked: Interactive permission or question prompt (blocked state)
  if (status === 'blocked' || (report && report.isBlocked)) {
    const screenText = history.screenText || (row && row.screenText) || '';
    const classified = classifyPrompt(screenText);
    const isSafe = (row && row.permissionPrompt && row.permissionPrompt.safe) || (report && report.promptSafe) || classified.safe;
    if (isSafe) {
      triggers.push({
        trigger: 'blocked',
        subtrigger: 'safe-continue',
        action: 'safe-continue',
        reason: 'permission prompt is safe to auto-continue',
      });
    } else {
      triggers.push({
        trigger: 'blocked',
        subtrigger: 'escalate-to-honcho',
        action: 'escalate',
        reason: 'interactive prompt requires head-honcho escalation',
      });
    }
  }

  // 4. context-ceiling: Context ceiling (ctx >= 85% or turn budget exceeded)
  const ctx = report && typeof report.ctx === 'number'
    ? report.ctx
    : (row && typeof row.ctx === 'number' ? row.ctx : (row && row.ctx && typeof row.ctx.v === 'number' ? row.ctx.v : null));
  const turnBudgetExceeded = Boolean((report && report.turnsExceeded) || (history && history.turnsExceeded));
  if ((ctx !== null && ctx >= 85) || turnBudgetExceeded) {
    triggers.push({
      trigger: 'context-ceiling',
      action: 'recycle',
      ctx,
      reason: ctx !== null && ctx >= 85 ? `context dilution ceiling reached (${ctx}%)` : 'turn budget exceeded',
    });
  }

  // 5. test-regression-2x: Two consecutive test regression cycles
  const tests = Array.isArray(history.tests) ? history.tests : [];
  let isTestReg2x = false;
  if (tests.length >= 2) {
    const last2 = tests.slice(-2);
    if (last2.every((t) => t.failed || t.regression || (typeof t.exitCode === 'number' && t.exitCode !== 0))) {
      isTestReg2x = true;
    }
  }
  if (!isTestReg2x && (history.testFailures >= 2 || (report && (report.testFailures >= 2 || report.testRegressionCount >= 2 || report.testRegression === 2)))) {
    isTestReg2x = true;
  }
  if (isTestReg2x) {
    triggers.push({
      trigger: 'test-regression-2x',
      action: 'escalate',
      reason: 'two consecutive test regression cycles',
    });
  }

  if (triggers.length === 0) return null;
  const primary = triggers[0];
  return {
    trigger: primary.trigger,
    subtrigger: primary.subtrigger || null,
    action: primary.action,
    reason: primary.reason,
    ctx: primary.ctx,
    durationSec: primary.durationSec,
    all: triggers,
  };
}

// -----------------------------------------------------------------------------
// D3: Plan Executor
// -----------------------------------------------------------------------------

function emitDispatch(event, dispatch, task, options = {}, extra = {}) {
  return emitDaemon(event, {
    worker_id: dispatch.pane,
    pane_id: dispatch.pane,
    task: task && task.id,
    agent: dispatch.tool,
    model: dispatch.model,
    effort: dispatch.effort,
    run_id: dispatch.ledgerEntry && dispatch.ledgerEntry.runId,
    status: extra.status || 'working',
    severity: extra.severity,
    note: extra.note,
  }, options);
}

async function executePlan(plan, crewConfig, options = {}) {
  // G2 Approval Gate: the daemon spawns nothing until the human approves the plan.
  if (!plan || plan.approved !== true) {
    return {
      dispatches: [],
      escalations: [
        {
          id: 'unapproved-plan',
          type: 'plan_unapproved',
          severity: 'routine',
          reason: 'plan requires human approval before spawning workers',
          at: new Date().toISOString(),
        },
      ],
      refused: true,
      reason: 'plan requires human approval before spawning workers',
    };
  }

  // D4 Circuit Breakers: gate dispatches on rolling burn projection and pool remaining.
  const burnRatio = options.burnRatio !== undefined
    ? options.burnRatio
    : (crewConfig && crewConfig.burnRatio !== undefined ? crewConfig.burnRatio : 0);
  const poolRemainingRatio = options.poolRemainingRatio !== undefined
    ? options.poolRemainingRatio
    : (crewConfig && crewConfig.poolRemainingRatio !== undefined ? crewConfig.poolRemainingRatio : 1.0);
  const breaker = evaluateCircuitBreakers(burnRatio, poolRemainingRatio);

  if (breaker.status === 'pause') {
    return {
      dispatches: [],
      escalations: [
        {
          id: 'breaker-pause',
          type: 'circuit_breaker_pause',
          severity: 'hard',
          reason: breaker.reason,
          at: new Date().toISOString(),
        },
      ],
      breaker,
      paused: true,
      reason: breaker.reason,
    };
  }

  const tasksList = plan && Array.isArray(plan.tasks) ? plan.tasks : [];
  const tierTable = (crewConfig && crewConfig.tiers) || Object.create(null);
  const ledgerFile = options.ledgerFile;

  const dispatches = [];
  const escalations = [];
  const maxDispatches = breaker.status === 'throttle' ? 1 : tasksList.length;

  for (let idx = 0; idx < tasksList.length; idx++) {
    const t = tasksList[idx];
    if (dispatches.length >= maxDispatches) {
      escalations.push({
        id: `throttle-held-${t.id}`,
        type: 'dispatch_throttled',
        severity: 'routine',
        taskId: t.id,
        reason: 'dispatch throttled due to rolling burn past 80%',
        at: new Date().toISOString(),
      });
      continue;
    }

    const tier = t.tier || 'balanced';
    const tierConfig = tierTable[tier];

    // Refusal is a feature: if tier is missing from tier table, escalate gap.
    if (!tierConfig || (!tierConfig.model && !tierConfig.effort)) {
      escalations.push({
        id: `gap-${t.id}`,
        type: 'plan_gap',
        severity: 'routine',
        taskId: t.id,
        reason: `missing tier-table row for tier "${tier}"`,
        at: new Date().toISOString(),
      });
      continue;
    }

    const assignedModel = tierConfig.model;
    const assignedEffort = tierConfig.effort || 'medium';
    const assignedTool = tierConfig.tool || 'agy';
    const assignedWorktree = path.join(options.worktreesRoot || os.tmpdir(), `wt-${t.id}`);

    // One run id for the launch and its ledger row.
    const runId = options.recordLedger === false ? null : ledger.newRunId();
    const startedAt = new Date().toISOString();
    const record = (extra = {}) => {
      if (!runId) return null;
      try {
        return ledger.recordSpawn({
          runId,
          at: startedAt,
          paneId: t.pane || `pane-${t.id}`,
          task: t.id,
          role: 'worker',
          kind: t.kind || 'feature',
          tier,
          tool: assignedTool,
          model: assignedModel,
          effort: assignedEffort,
          ...extra,
        }, ledgerFile).entry;
      } catch (e) {
        // A live worker is never killed over a lost row.
        (options.stderr || process.stderr).write(`roostr daemon: task ${t.id}: spawn row not written: ${e.message}\n`);
        return null;
      }
    };

    const dispatch = {
      taskId: t.id,
      pane: t.pane || `pane-${t.id}`,
      worktree: assignedWorktree,
      model: assignedModel,
      effort: assignedEffort,
      tool: assignedTool,
      tier,
      ledgerEntry: null,
      hygiene: 'context_reset_only',
      spawned: false,
    };

    // Real spawning. Headless via runner.spawnHeadless is the default; a
    // caller that still passes a herdr viewer gets the legacy pane path.
    if (options.spawn) {
      if (options.herdr) {
        try {
          const basePane = options.basePane || 'root';
          const newPane = await options.herdr.splitPane(basePane, 'right', assignedWorktree);
          await options.herdr.startAgent(t.id, assignedTool, newPane, ['--model', assignedModel]);
          await options.herdr.renamePane(newPane, t.title);
          dispatch.pane = newPane;
          dispatch.spawned = true;
          // The viewer path passes only the model to the agent.
          dispatch.ledgerEntry = record({ paneId: newPane, effortPassed: false });
          emitDispatch('worker.spawned', dispatch, t, options);
          emitDispatch('worker.heartbeat', dispatch, t, options);
        } catch (err) {
          dispatch.spawned = false;
          dispatch.spawnError = err.message;
          emitDispatch('worker.failed', dispatch, t, options, { status: 'failed', severity: 'action', note: err.message });
          escalations.push({
            id: `spawn-err-${t.id}`,
            type: 'spawn_error',
            severity: 'routine',
            taskId: t.id,
            reason: err.message,
            at: new Date().toISOString(),
          });
        }
      } else {
        const spawnHeadless = options.spawnHeadless || require('./runner').spawnHeadless;
        try {
          const out = await spawnHeadless({
            id: t.id,
            runId,
            kind: assignedTool,
            task: t.title,
            cwd: assignedWorktree,
            model: assignedModel,
            effort: assignedEffort,
            owner: options.owner || null,
            orchestrator: options.orchestratorName
              || (crewConfig && crewConfig.orchestratorName)
              || 'head-honcho',
            registryFile: options.registryFile,
            logsDir: options.logsDir,
          }, options.spawnDeps || {});
          if (!out || out.error) throw new Error((out && out.error) || 'headless spawn failed');
          dispatch.pane = out.id;
          dispatch.worker = out;
          dispatch.spawned = true;
          dispatch.ledgerEntry = record({ paneId: out.id });
          emitDispatch('worker.spawned', dispatch, t, options);
          emitDispatch('worker.heartbeat', dispatch, t, options);
        } catch (err) {
          dispatch.spawned = false;
          dispatch.spawnError = err.message;
          emitDispatch('worker.failed', dispatch, t, options, { status: 'failed', severity: 'action', note: err.message });
          escalations.push({
            id: `spawn-err-${t.id}`,
            type: 'spawn_error',
            severity: 'routine',
            taskId: t.id,
            reason: err.message,
            at: new Date().toISOString(),
          });
        }
      }
    } else {
      // A plan-only run still records what it assigned.
      dispatch.ledgerEntry = record();
    }

    dispatches.push(dispatch);
  }

  return {
    dispatches,
    escalations,
    breaker,
    throttled: breaker.status === 'throttle',
  };
}

function handleHygiene(signal) {
  if (signal === 'contamination_detected') {
    return { action: 'full_pane_recycle', preserveWorktree: false };
  }
  return { action: 'context_reset_only', preserveWorktree: true };
}

// -----------------------------------------------------------------------------
// D4: Escalation Queue & Wake Delivery
// -----------------------------------------------------------------------------

function queueEscalation(dState, item, options = {}) {
  const esc = {
    id: item.id || `esc-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    type: item.type || 'state_exception',
    severity: item.severity || 'routine',
    paneId: item.paneId || null,
    taskId: item.taskId || null,
    reason: item.reason || 'unclassified exception',
    at: item.at || new Date().toISOString(),
    details: item.details || null,
  };

  dState.escalations.push(esc);
  const queueFile = options.escalationsFile || escalationsFile();
  state.writeJson(queueFile, dState.escalations);

  return esc;
}

function evaluateCircuitBreakers(burnRatio, poolRemainingRatio, options = {}) {
  let breaker;
  if (poolRemainingRatio < 0.15) breaker = { status: 'pause', reason: 'remaining pool under 15%' };
  else if (burnRatio >= 0.80) breaker = { status: 'throttle', reason: 'rolling burn projection past 80%' };
  else breaker = { status: 'normal', reason: 'within quota bounds' };

  const previous = options.previousStatus || lastBreakerStatus;
  lastBreakerStatus = breaker.status;
  if (breaker.status !== 'normal' && breaker.status !== previous) {
    emitDaemon('pool.low', {
      severity: breaker.status === 'pause' ? 'critical' : 'action',
      note: breaker.reason,
      checks: [{ name: 'pool-remaining', verdict: poolRemainingRatio < 0.15 ? 'fail' : 'pass' }],
    }, options);
  }
  return breaker;
}

function resetBreakerStatus() {
  lastBreakerStatus = 'normal';
}

// One verification result. `checks` defaults to the result itself when the
// caller did not pass a list. A failing check raises severity to action.
function emitGateResult(result = {}, options = {}) {
  const verdict = result.verdict === 'pass' ? 'pass' : 'fail';
  const checkList = Array.isArray(result.checks)
    ? result.checks
    : [{ name: result.name || 'gate', verdict, exit_code: result.exit_code, evidence_ref: result.evidence_ref }];
  return emitDaemon('gate.result', {
    task: result.task,
    run_id: result.run_id,
    worker_id: result.worker_id,
    pane_id: result.pane_id,
    verdict,
    exit_code: result.exit_code,
    checks: checkList,
    evidence_ref: result.evidence_ref,
    note: result.note,
    severity: result.severity || (verdict === 'pass' ? 'notice' : 'action'),
  }, options);
}

function emitAcceptanceVerdict(result = {}, options = {}) {
  const verdict = result.verdict === 'GO' ? 'GO' : 'NO-GO';
  return emitDaemon('acceptance.verdict', {
    task: result.task,
    run_id: result.run_id,
    worker_id: result.worker_id,
    pane_id: result.pane_id,
    verdict,
    evidence_ref: result.evidence_ref,
    note: result.note,
    severity: result.severity || (verdict === 'GO' ? 'notice' : 'action'),
  }, options);
}

// A capture result: one row per workspace with `{ label, status }`. Saving and
// unchanged both pass; an error row fails.
function emitBackupResult(rows = [], options = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const failed = list.filter((r) => r && r.status === 'error');
  return emitDaemon('backup.result', {
    checks: list.map((r) => ({
      name: r.label || r.workspaceId || 'workspace',
      verdict: r.status === 'error' ? 'fail' : 'pass',
    })),
    note: `${list.length} workspace${list.length === 1 ? '' : 's'}, ${failed.length} failed`,
    severity: failed.length ? 'action' : 'info',
  }, options);
}

function deliverWakes(dState, options = {}) {
  const now = options.now !== undefined ? options.now : Date.now();
  const today = new Date(now).toISOString().slice(0, 10);
  if (dState.wakes.today !== today) {
    dState.wakes = { today, perEventCount: 0, perDigestCount: 0, history: [] };
  }

  const crew = options.crewConfig || {};
  const countingMode = (crew.daemon && crew.daemon.wakeCounting) || null;

  const hardBlocks = dState.escalations.filter((e) => e.severity === 'hard');
  const routineItems = dState.escalations.filter((e) => e.severity !== 'hard');

  const delivered = [];
  const held = [];

  // Hard blocks deliver immediately
  for (const h of hardBlocks) {
    const currentCount = countingMode === 'per-digest' ? dState.wakes.perDigestCount : dState.wakes.perEventCount;
    if (currentCount >= MAX_WAKES_PER_DAY) {
      held.push(h);
      continue;
    }
    dState.wakes.perEventCount++;
    if (countingMode === 'per-digest') dState.wakes.perDigestCount++;
    delivered.push({
      kind: 'hard_block_wake',
      items: [h],
      manifest: {
        wakeType: 'instant',
        severity: 'hard',
        items: [h],
        wakeCount: {
          perEvent: dState.wakes.perEventCount,
          perDigest: dState.wakes.perDigestCount,
          activeMode: countingMode,
        },
      },
    });
  }

  // Routine items deliver as single batched digest
  if (routineItems.length > 0) {
    const currentCount = countingMode === 'per-digest' ? dState.wakes.perDigestCount : dState.wakes.perEventCount;
    if (currentCount >= MAX_WAKES_PER_DAY) {
      held.push(...routineItems);
    } else {
      dState.wakes.perDigestCount++;
      dState.wakes.perEventCount += routineItems.length;
      delivered.push({
        kind: 'digest_wake',
        items: routineItems,
        manifest: {
          wakeType: 'batched_digest',
          severity: 'routine',
          count: routineItems.length,
          items: routineItems,
          wakeCount: {
            perEvent: dState.wakes.perEventCount,
            perDigest: dState.wakes.perDigestCount,
            activeMode: countingMode,
          },
        },
      });
    }
  }

  let holdReport = null;
  // The hold manifest names the lead orchestrator from configuration. The
  // legacy `holdReportForRoman` field is kept only for callers written before
  // the orchestrator name became configurable.
  const orchestratorName = options.orchestratorName
    || (options.crewConfig && options.crewConfig.orchestratorName)
    || 'head-honcho';
  let holdReportForOrchestrator = null;
  let holdReportForRoman = null;
  if (held.length > 0) {
    holdReport = {
      type: 'operator_hold_manifest',
      recipient: 'operator',
      reason: `daily wake cap reached (${MAX_WAKES_PER_DAY})`,
      heldCount: held.length,
      items: held,
      at: new Date(now).toISOString(),
    };
    holdReportForOrchestrator = {
      recipient: orchestratorName,
      reason: `daily wake cap reached (${MAX_WAKES_PER_DAY})`,
      heldCount: held.length,
      items: held,
    };
    holdReportForRoman = {
      recipient: 'roman',
      reason: `daily wake cap reached (${MAX_WAKES_PER_DAY})`,
      heldCount: held.length,
      items: held,
    };
    const operatorFile = options.operatorHoldFile
      || path.join(path.dirname(options.stateFile || daemonStateFile()), 'operator-hold.json');
    state.writeJson(operatorFile, holdReport);
  }

  // Clear delivered escalations
  dState.escalations = held;
  saveDaemonState(dState, options.stateFile || daemonStateFile());

  return {
    delivered,
    held,
    holdReport,
    holdReportForOrchestrator,
    holdReportForRoman,
    wakeCount: {
      perEvent: dState.wakes.perEventCount,
      perDigest: dState.wakes.perDigestCount,
    },
  };
}

const STRUCTURAL_NUDGES = {
  stalled_output: 'Nudge: Check your task brief and exit criteria. Commit no files and report progress.',
  repeated_error: 'Nudge: The last command failed repeatedly. Inspect the exact error string and choose an alternate path.',
  interactive_prompt: 'Nudge: You are waiting at an interactive prompt. Automated execution cannot confirm prompts; proceed or escalate.',
};

function sendNudge(paneId, templateKey, options = {}) {
  const text = STRUCTURAL_NUDGES[templateKey] || templateKey;
  const herdr = options.herdr || require('./herdr');
  if (herdr && typeof herdr.promptAgent === 'function') {
    herdr.promptAgent(paneId, text).catch(() => {});
  }
  return { paneId, text };
}

module.exports = {
  LIFECYCLE_STATES,
  MAX_WAKES_PER_DAY,
  STRUCTURAL_NUDGES,
  daemonStateFile,
  escalationsFile,
  createInitialState,
  loadDaemonState,
  saveDaemonState,
  processEvent,
  reconcileFromTransitions,
  classifyPrompt,
  recordCommandFailure,
  recordTestFailure,
  checkTimers,
  evaluatePane,
  executePlan,
  handleHygiene,
  queueEscalation,
  evaluateCircuitBreakers,
  resetBreakerStatus,
  emitGateResult,
  emitAcceptanceVerdict,
  emitBackupResult,
  deliverWakes,
  sendNudge,
};

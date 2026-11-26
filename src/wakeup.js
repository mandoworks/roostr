'use strict';

const fs = require('fs');
const path = require('path');
const stateDir = require('./state-dir');
const defaultHerdr = require('./viewers/herdr');

const seenTransitions = new Set();

function resetDedupe() {
  seenTransitions.clear();
}

function sanitizeOwner(owner) {
  const raw = typeof owner === 'string' && owner.trim() ? owner.trim() : 'orchestrator';
  return raw.replace(/[^a-zA-Z0-9._-]/g, '_');
}

function defaultStateForEvent(event) {
  if (event === 'worker.done') return 'done';
  if (event === 'worker.failed') return 'failed';
  if (event === 'worker.blocked') return 'waiting-approval';
  return 'unknown';
}

function wakeupsDir() {
  return stateDir.resolvePath('wakeups', [], {
    dirEnvNames: ['ROOSTR_STATE_DIR', 'CREW_BOARD_STATE_DIR'],
  });
}

function appendWakeupDrop(record, options = {}) {
  const dir = options.wakeupsDir || wakeupsDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${sanitizeOwner(record.owner)}.jsonl`);
  const line = `${JSON.stringify(record)}\n`;
  fs.appendFileSync(file, line, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Best-effort permission enforcement.
  }
  return file;
}

function findMatchingAgent(snap, owner) {
  if (!snap || !Array.isArray(snap.agents)) return null;
  const target = String(owner || '').trim().toLowerCase();
  if (!target) return null;
  const panesById = new Map(
    (Array.isArray(snap.panes) ? snap.panes : [])
      .filter((p) => p && typeof p.pane_id === 'string')
      .map((p) => [p.pane_id, p])
  );

  for (const agent of snap.agents) {
    if (!agent || typeof agent.pane_id !== 'string') continue;
    const pane = panesById.get(agent.pane_id);
    const candidates = [
      agent.name,
      agent.agent,
      agent.label,
      agent.role,
      agent.pane_id,
      pane && pane.label,
    ]
      .filter((v) => typeof v === 'string' && v.trim())
      .map((v) => v.trim().toLowerCase());
    if (candidates.includes(target)) {
      return agent;
    }
  }
  return null;
}

async function dispatchWakeup(event, worker, options = {}) {
  try {
    if (!worker || !worker.id || !event) {
      return { dropped: false, nudged: false, deduped: false };
    }
    const seen = options.seen instanceof Set ? options.seen : seenTransitions;
    const dedupeKey = `${worker.id}:${event}`;
    if (seen.has(dedupeKey)) {
      return { dropped: false, nudged: false, deduped: true };
    }
    seen.add(dedupeKey);

    const owner = sanitizeOwner(worker.owner);
    const state = worker.state || defaultStateForEvent(event);
    const task = worker.task || '';
    const record = {
      ts: new Date(Number.isFinite(options.now) ? options.now : Date.now()).toISOString(),
      event,
      workerId: worker.id,
      owner,
      state,
      task: worker.task || null,
      cwd: worker.cwd || null,
      logFile: worker.logFile || null,
    };

    const file = appendWakeupDrop(record, options);

    let nudged = false;
    try {
      const herdr = options.herdr || defaultHerdr;
      if (herdr && typeof herdr.isAvailable === 'function' && await herdr.isAvailable()) {
        const snap = typeof herdr.snapshot === 'function' ? await herdr.snapshot() : null;
        const match = findMatchingAgent(snap, owner);
        const agentStatus = match && (match.status || match.state);
        if (match && (agentStatus === 'idle' || agentStatus === 'done')) {
          const promptText = `roostr wakeup: worker ${worker.id} is ${state} (${task || 'no task'}). Check its report/log and continue.`;
          if (typeof herdr.promptAgent === 'function') {
            await herdr.promptAgent(match.pane_id, promptText);
            nudged = true;
          }
        }
      }
    } catch {
      // Degrade silently to the JSONL drop when Herdr is unavailable or fails.
    }

    return { dropped: true, nudged, deduped: false, file };
  } catch {
    return { dropped: false, nudged: false, deduped: false };
  }
}

module.exports = {
  dispatchWakeup,
  resetDedupe,
  sanitizeOwner,
  findMatchingAgent,
  wakeupsDir,
};

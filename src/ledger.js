'use strict';
// The orchestration ledger: one JSON object per line, append only.
// Default ~/.roostr/orchestration.jsonl, override with ROOSTR_LEDGER / CREW_BOARD_LEDGER or ROOSTR_STATE_DIR / CREW_BOARD_STATE_DIR.
//
// The ledger stores the effort recommendation, the effort actually used and the
// outcome. A spawn row says only what was launched: the advisor's pick goes in
// the recommended* fields and never fills tool, model, effort or tier.
// It never stores prompts, transcripts, pane screens or secrets.
// The file grows without bound and must be rotated by hand.

const crypto = require('node:crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const advisor = require('./advisor');
const capabilities = require('./tools/capabilities');
const config = require('./config');
const crewfile = require('./crewfile');
const rotate = require('./rotate');
const log = require('./log');
const stateDir = require('./state-dir');

const TIERS = ['fast', 'balanced', 'reasoning'];
const RESULTS = ['pass', 'fail', 'blocked'];

function ledgerPath(options = {}) {
  return stateDir.resolvePath('orchestration.jsonl', ['ROOSTR_LEDGER', 'CREW_BOARD_LEDGER'], {
    ...options,
    dirEnvNames: stateDir.DIR_ENV_NAMES,
  });
}

function readEntries(file = ledgerPath()) {
  const files = [...rotate.archiveList(file), file];
  const out = [];
  for (const source of files) {
    let text;
    try {
      text = fs.readFileSync(source, 'utf8');
    } catch {
      continue;
    }
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (entry && typeof entry === 'object' && !Array.isArray(entry)) out.push(entry);
      } catch {
        log.warn(`skipping corrupted ledger line ${i + 1} in ${source}`);
      }
    }
  }
  return out;
}

const readAll = readEntries;

function isInsideTmp(target) {
  if (!target) return false;
  const resolved = path.resolve(target);
  const rawTmp = path.resolve(os.tmpdir());
  if (resolved === rawTmp || resolved.startsWith(rawTmp + path.sep)) return true;
  try {
    const realTmp = fs.realpathSync(rawTmp);
    return resolved === realTmp || resolved.startsWith(realTmp + path.sep);
  } catch {
    return false;
  }
}

function append(entry, file = ledgerPath()) {
  const target = path.resolve(file);
  if (process.env.NODE_TEST_CONTEXT) {
    const home = os.homedir();
    const realDefault = path.resolve(home, '.roostr', 'orchestration.jsonl');
    if (!isInsideTmp(home) && target === realDefault) {
      throw new Error(`refusing to write to real ledger during tests: ${target}`);
    }
  }
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.appendFileSync(file, JSON.stringify(entry) + '\n', { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Backends without POSIX modes are fine.
  }
  rotate.maybeRotate(file);
  return entry;
}

function findSpawn(runId, file = ledgerPath()) {
  const entries = readEntries(file);
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e && e.event === 'spawn' && e.runId === runId) return e;
  }
  return null;
}

function newRunId() {
  return crypto.randomUUID();
}

// T3 has no effort flag; the effort travels as a provider option.
function t3OptionEffort(options) {
  for (const option of Array.isArray(options) ? options : []) {
    const match = /^(?:effort|reasoningEffort)=(\S+)$/.exec(String(option));
    if (match) return match[1];
  }
  return null;
}

// What the tool really receives: a level, `n/a` when it cannot be passed, or
// null when nothing was requested or the tool is not known.
function effectiveFor(opts, requested) {
  const cap = capabilities.getCapability(opts.tool);
  if (!cap) return null;
  if (opts.effortPassed === false) return 'n/a';
  if (String(opts.tool).trim().toLowerCase() === 't3') return t3OptionEffort(opts.t3Options) || 'n/a';
  if (!capabilities.capabilityPassesEffort(cap)) return 'n/a';
  return capabilities.effectiveEffort(opts.tool, requested, opts.model);
}

// The one writer of spawn rows, for every launch path. A caller that launches
// creates the run id first (newRunId) and passes it here and to the runner.
// `describe` is classified for the kind and never stored.
function recordSpawn(opts = {}, file = ledgerPath()) {
  const paneId = opts.paneId || opts.pane;
  const task = opts.task;
  if (!paneId) throw new Error('pane id is required');
  if (!task) throw new Error('task is required');
  if (opts.tier && !TIERS.includes(opts.tier)) throw new Error(`unknown tier: ${opts.tier}`);
  if (opts.effort && !config.EFFORTS.includes(opts.effort)) throw new Error(`unknown effort: ${opts.effort}`);

  const rec = advisor.recommend(opts.describe || task, opts.effort || null, opts.model || null, { kind: opts.kind || null, crew: opts.crew || null });
  const requested = opts.effort || t3OptionEffort(opts.t3Options);
  const effective = effectiveFor(opts, requested);
  const entry = {
    schema: 2,
    at: opts.at || new Date().toISOString(),
    event: 'spawn',
    runId: opts.runId || newRunId(),
    paneId,
    name: opts.name || paneId,
    role: opts.role || 'worker',
    kind: rec.kind,
    task,
    tool: opts.tool || null,
    tier: opts.tier || null,
    effort: effective === 'n/a' ? null : (effective || requested || null),
    effortRequested: requested || null,
    effortEffective: effective,
    model: opts.model || null,
    recommendedTool: rec.recommendedTool || null,
    recommendedTier: rec.recommendedTier,
    recommendedEffort: rec.recommendedEffort,
    recommendedModel: rec.recommendedModel || null,
    recommendedSkills: Array.isArray(opts.recommendedSkills) ? opts.recommendedSkills : null,
    overridden: opts.overridden || null,
    explored: Boolean(opts.explored),
    propensity: Number.isFinite(opts.propensity) ? opts.propensity : null,
    policyVersion: opts.policyVersion || null,
    // Each dispatch of a task is its own run. A re-dispatch points back at the
    // run it replaces, so rework is scored against the model of each attempt.
    attempt: Number.isInteger(Number(opts.attempt)) && Number(opts.attempt) > 0 ? Number(opts.attempt) : 1,
    parentRunId: typeof opts.parentRunId === 'string' && opts.parentRunId ? opts.parentRunId : null,
    skills: Array.isArray(opts.skills)
      ? opts.skills.filter((s) => s && s.name).slice(0, 3).map((s) => ({
        name: String(s.name),
        hash: typeof s.hash === 'string' ? s.hash : null,
        bytes: Number(s.bytes) || 0,
      }))
      : null,
    outcome: null,
    rework: 0,
    cost: null,
    durationMs: null,
    note: null,
  };
  append(entry, file);
  return { entry, recommendation: rec };
}

function outcome(opts = {}, file = ledgerPath()) {
  const runId = opts.runId || opts.run;
  if (!runId) throw new Error('run id is required');
  if (!RESULTS.includes(opts.result)) throw new Error(`result must be one of ${RESULTS.join(', ')}`);
  const spawnEntry = findSpawn(runId, file);
  if (!spawnEntry) throw new Error(`unknown run id: ${runId}`);
  const entries = readEntries(file);
  if (entries.some((e) => e && e.event === 'outcome' && e.runId === runId)) {
    throw new Error(`run already has an outcome: ${runId}`);
  }
  const now = Date.now();
  const started = Date.parse(spawnEntry.at);
  const rework = Number.isFinite(Number(opts.rework)) ? Math.max(0, Number(opts.rework)) : 0;
  const cost = Number.isFinite(Number(opts.cost)) && opts.cost !== null && opts.cost !== '' ? Number(opts.cost) : null;
  const entry = {
    at: new Date(now).toISOString(),
    event: 'outcome',
    runId,
    outcome: opts.result,
    rework,
    cost,
    durationMs: Number.isFinite(started) ? Math.max(0, now - started) : null,
    note: opts.note || null,
  };
  append(entry, file);
  return entry;
}

// The last verify recorded for a run, or null. Read from the `verify` event
// rows `tasks verify` writes; a later verify replaces an earlier one.
function latestVerify(entries, runId) {
  if (!runId || !Array.isArray(entries)) return null;
  let last = null;
  for (const e of entries) {
    if (e && e.event === 'verify' && e.runId === runId) last = e;
  }
  return last;
}

function isPollutedEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.name === 'mac-doc') return true;
  if (Array.isArray(entry.skills)) {
    for (const s of entry.skills) {
      const name = typeof s === 'string' ? s : (s && typeof s.name === 'string' ? s.name : null);
      if (name === 'aaa' || name === 'bbb') return true;
    }
  }
  return false;
}

function doctor(options = {}) {
  const file = options.file || ledgerPath();
  const quarantine = Boolean(options.quarantine);
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return {
        file,
        total: 0,
        polluted: 0,
        clean: 0,
        labeled: 0,
        quarantined: 0,
        quarantineFile: null,
      };
    }
    throw err;
  }

  let total = 0;
  let labeled = 0;
  const pollutedLines = [];
  const cleanLines = [];

  for (const rawLine of text.split('\n')) {
    if (!rawLine.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(rawLine);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    total += 1;
    if (entry.event === 'outcome' || Boolean(entry.outcome)) labeled += 1;
    if (isPollutedEntry(entry)) pollutedLines.push(rawLine);
    else cleanLines.push(rawLine);
  }

  let quarantineFile = null;
  let quarantined = 0;
  if (quarantine && pollutedLines.length > 0) {
    const dir = path.dirname(file);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    quarantineFile = path.join(dir, 'orchestration.quarantine.jsonl');
    fs.appendFileSync(quarantineFile, pollutedLines.join('\n') + '\n', { mode: 0o600 });
    try {
      fs.chmodSync(quarantineFile, 0o600);
    } catch {
      // Backends without POSIX modes are fine.
    }
    const tmpFile = path.join(dir, `${path.basename(file)}.tmp.${process.pid}.${Date.now()}`);
    fs.writeFileSync(tmpFile, cleanLines.length ? cleanLines.join('\n') + '\n' : '', { mode: 0o600 });
    try {
      fs.chmodSync(tmpFile, 0o600);
    } catch {
      // Backends without POSIX modes are fine.
    }
    fs.renameSync(tmpFile, file);
    quarantined = pollutedLines.length;
  }

  return {
    file,
    total,
    polluted: pollutedLines.length,
    clean: cleanLines.length,
    labeled,
    quarantined,
    quarantineFile,
  };
}

function flagValue(args, name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

function formatSpawn({ entry, recommendation }) {
  return [
    `run:         ${entry.runId}`,
    `tier:        ${entry.tier || recommendation.recommendedTier} · effort ${entry.effort || recommendation.recommendedEffort}`,
    `model:       ${entry.model || recommendation.recommendedModel || '?'}`,
    `tool:        ${recommendation.recommendedTool || '?'}`,
    `rationale:   ${recommendation.rationale}`,
    ...(recommendation.fallbacks.length ? [`fallbacks:   ${recommendation.fallbacks.join(', ')}`] : []),
    ...(recommendation.requiresModelChoice ? ['choice:      preferred model is disabled; pick one fallback'] : []),
  ].join('\n');
}

function main(args = [], deps = {}) {
  let argv = args.slice();
  let sub = null;
  if (argv[0] === 'spawn' || argv[0] === 'outcome' || argv[0] === 'doctor') {
    sub = argv[0];
    argv = argv.slice(1);
  } else if (argv.includes('--run') || argv.includes('--result')) {
    sub = 'outcome';
  } else {
    sub = 'spawn';
  }

  // An outcome grades a run, so the run itself may not record one. Every spawn
  // path marks its child with ROOSTR_WORKER=1 (src/runner.js). A guardrail, not
  // a sandbox: a worker running as the same user can unset it.
  const env = deps.env || process.env;
  if (sub === 'outcome' && env && env.ROOSTR_WORKER) {
    console.error('roostr outcome: refused inside a worker (ROOSTR_WORKER is set); a person must run it');
    return 4;
  }

  try {
    const json = argv.includes('--json');
    if (sub === 'doctor') {
      const report = doctor({
        file: flagValue(argv, '--file') || ledgerPath(),
        quarantine: argv.includes('--quarantine'),
      });
      if (json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        const lines = [
          `file:        ${report.file}`,
          `total:       ${report.total}`,
          `clean:       ${report.clean}`,
          `polluted:    ${report.polluted}`,
          `labeled:     ${report.labeled}`,
        ];
        if (report.quarantined > 0) {
          lines.push(`quarantined: ${report.quarantined} -> ${report.quarantineFile}`);
        }
        console.log(lines.join('\n'));
      }
      return 0;
    }

    const crewPath = flagValue(argv, '--crew') || crewfile.findCrewFile(process.cwd());
    const crew = crewPath ? crewfile.loadCrew(crewPath) : null;
    if (sub === 'spawn') {
      const paneId = flagValue(argv, '--pane');
      const task = flagValue(argv, '--task');
      if (!paneId || !task) {
        console.error('usage: roostr spawn --pane <id> --task "<task>" [--role worker] [--kind <kind>] [--tier fast|balanced|reasoning] [--effort low|medium|high|xhigh|max] [--model <name>] [--crew <file>] [--json]');
        return 2;
      }
      const result = recordSpawn({
        paneId,
        task,
        role: flagValue(argv, '--role') || undefined,
        name: flagValue(argv, '--name') || undefined,
        tier: flagValue(argv, '--tier') || undefined,
        effort: flagValue(argv, '--effort') || undefined,
        model: flagValue(argv, '--model') || undefined,
        kind: flagValue(argv, '--kind') || undefined,
        crew,
      });
      if (json) console.log(JSON.stringify({ runId: result.entry.runId, entry: result.entry, recommendation: result.recommendation }, null, 2));
      else console.log(formatSpawn(result));
      return 0;
    }

    const runId = flagValue(argv, '--run');
    const result = flagValue(argv, '--result');
    if (!runId || !result) {
      console.error('usage: roostr outcome --run <runId> --result pass|fail|blocked [--rework N] [--cost N] [--note "<text>"] [--json]');
      return 2;
    }
    const entry = outcome({
      runId,
      result,
      rework: flagValue(argv, '--rework'),
      cost: flagValue(argv, '--cost'),
      note: flagValue(argv, '--note') || undefined,
    });
    if (json) console.log(JSON.stringify(entry, null, 2));
    else console.log(`outcome:     ${entry.outcome} · run ${entry.runId}`);
    return 0;
  } catch (e) {
    console.error(`roostr ${sub}: ${e.message}`);
    return 1;
  }
}

module.exports = {
  ledgerPath,
  readEntries,
  readAll,
  append,
  findSpawn,
  latestVerify,
  newRunId,
  recordSpawn,
  spawn: recordSpawn,
  outcome,
  doctor,
  main,
};

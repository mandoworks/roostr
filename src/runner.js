'use strict';
// roostr run: launch an agent detached and headless, capture everything it
// prints to a per-run log under ~/.roostr/logs/, and keep the run visible on
// the board through ~/.roostr/registry.json. No terminal pane is involved:
// sessions persist on disk and resume later from the stored session id.
//
// Placement follows docs/spawn-policy.md: OVH by default, the Mac only when the
// caller names a reason. Every command runs through spawn with an argv array.
// There is no shell anywhere in this file.

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('child_process');

const stateDir = require('./state-dir');
const fileState = require('./state');
const ram = require('./ram');
const governor = require('./governor');
const t3 = require('./t3');
const t3remote = require('./t3remote');
const t3mcp = require('./t3mcp');
const skillLibrary = require('./skill-library');
const capabilities = require('./tools/capabilities');
const ledger = require('./ledger');
const config = require('./config');

const KINDS = ['opencode', 'kilo', 'claude', 'agy', 'codex', 'dsh', 't3', 'custom'];
const LOG_DIR_ENV = ['ROOSTR_STATE_DIR', 'CREW_BOARD_STATE_DIR'];
const REGISTRY_ENV = ['ROOSTR_REGISTRY', 'CREW_BOARD_REGISTRY'];
const ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const TERMINAL_STATES = new Set(['done', 'failed']);
const KILLED_EXIT_CODES = new Set([128, 129, 130, 137, 143]);
const SKILLS_WINDOW_MS = 2 * 60 * 1000;

function exitOutcomeFor({ state, exitCode, killed = false, t3Status = null } = {}) {
  if (killed) return 'blocked';
  if (typeof exitCode === 'number' && KILLED_EXIT_CODES.has(exitCode)) return 'blocked';
  if (t3Status === 'stopped') return 'blocked';
  if (state === 'failed') return 'fail';
  if (state === 'done') return 'pass';
  return null;
}

// Write one stage=exit outcome row to the ledger when a worker turns terminal.
// Idempotent per runId across both in-memory flags and the ledger file itself.
function recordExitOutcome(worker, options = {}) {
  if (!worker || !worker.runId || worker.exitOutcomeRecorded) return false;
  const state = options.state !== undefined ? options.state : worker.state;
  const exitCode = options.exitCode !== undefined ? options.exitCode : worker.exitCode;
  const outcome = options.outcome || exitOutcomeFor({
    state,
    exitCode,
    killed: options.killed === true,
    t3Status: options.t3Status || null,
  });
  if (!outcome) return false;

  const nowMs = options.now instanceof Date
    ? options.now.getTime()
    : (typeof options.now === 'number' ? options.now : Date.now());
  const when = new Date(nowMs).toISOString();
  const startedMs = worker.startedAt ? new Date(worker.startedAt).getTime() : NaN;
  const durationMs = options.late || !Number.isFinite(startedMs) ? null : Math.max(0, nowMs - startedMs);
  const hasExplicitLedger = Boolean(
    options.ledgerFile
    || process.env.ROOSTR_LEDGER
    || process.env.CREW_BOARD_LEDGER
    || process.env.ROOSTR_STATE_DIR
    || process.env.CREW_BOARD_STATE_DIR
  );

  let recorded = false;
  if (hasExplicitLedger || !process.env.NODE_TEST_CONTEXT) {
    const targetFile = options.ledgerFile || ledger.ledgerPath();
    try {
      fileState.withFileLock(targetFile, () => {
        const entries = ledger.readEntries(targetFile);
        if (entries.some((e) => e && e.event === 'outcome' && e.stage === 'exit' && e.runId === worker.runId)) {
          return;
        }
        ledger.append({
          at: when,
          event: 'outcome',
          stage: 'exit',
          runId: worker.runId,
          outcome,
          rework: 0,
          cost: worker.costUsd ?? null,
          durationMs,
          exitCode: exitCode ?? null,
          note: options.note ?? null,
        }, targetFile);
        recorded = true;
      });
    } catch {
      // A ledger hiccup never fails a heartbeat or reconcile tick.
    }
  }
  worker.exitOutcomeRecorded = true;
  return recorded;
}

// A headless claude has nobody to answer a permission prompt, so edits are
// accepted and routine commands are allowed up front. `claude.allowedTools` and
// `claude.disallowedTools` in config.json replace these lists.
const CLAUDE_ALLOWED_TOOLS = Object.freeze([
  'Read', 'Edit', 'Write', 'Glob', 'Grep',
  'Bash(tsc:*)', 'Bash(vitest:*)', 'Bash(npm test:*)',
  'Bash(npx tsc:*)', 'Bash(npx vitest:*)', 'Bash(npm run build:*)', 'Bash(./verify.sh:*)',
  'Bash(git add:*)', 'Bash(git commit:*)', 'Bash(git diff:*)', 'Bash(git status:*)', 'Bash(git log:*)',
  'Bash(grep:*)', 'Bash(rg:*)', 'Bash(ls:*)', 'Bash(cat:*)', 'Bash(sed -n:*)', 'Bash(mkdir:*)',
]);
const CLAUDE_DISALLOWED_TOOLS = Object.freeze([
  'Bash(git push:*)', 'Bash(docker:*)', 'Bash(rm -rf:*)', 'Bash(systemctl:*)',
]);

// dsh (DeepSeek Harness) keeps its provider overlay and per-run selection
// overlays under ~/.roostr/dsh. The provider list carries no secret; the API
// key is read from the secrets dir at spawn time and passed only in the child
// environment.
const DSH_DIR_ENV = ['ROOSTR_DSH_DIR'];
const DSH_DEFAULT_MODEL = 'explabs/deepseek-v4.1-flash';
const DSH_SECRETS_DIR_ENV = ['ROOSTR_SECRETS_DIR'];
const DSH_KEY_FILE = 'explabs_api_key';

const USAGE = [
  'usage: roostr run --kind <opencode|kilo|claude|agy|codex|dsh|t3|custom> --task <text> [--cwd <dir>] [--owner <name>] [--model <m>] [--effort <e>] [--session <id>] [--placement ovh|mac] [--mac-reason <why>] [--ignore-governor] [--json]',
  '       roostr run --kind t3 --t3-provider <id> --t3-option <id=value> [--t3-option <id=value>] ...',
  '       roostr run logs <id> [--lines 40]',
  '       roostr run refresh [--json]',
].join('\n');

// The log directory is shared truth with the rest of Roostr, so it resolves
// through state-dir exactly like sessions and daemon state do.
function logsDir(options = {}) {
  if (options.logsDir) return options.logsDir;
  return stateDir.resolvePath('logs', [], { dirEnvNames: LOG_DIR_ENV });
}

function registryFile(options = {}) {
  if (options.registryFile) return options.registryFile;
  return stateDir.resolvePath('registry.json', REGISTRY_ENV, { dirEnvNames: LOG_DIR_ENV });
}

// ---- dsh (DeepSeek Harness) -----------------------------------------------
// dsh has no --model/--effort flag. A provider overlay declares the pi-ai
// route; a second per-run overlay picks the provider, model and reasoning
// effort. The API key is read from disk at spawn time and handed to the child
// only through its environment.

function dshDir(options = {}) {
  if (options.dshDir) return options.dshDir;
  for (const name of DSH_DIR_ENV) {
    if (process.env[name]) return process.env[name];
  }
  return path.join(os.homedir(), '.roostr', 'dsh');
}

function dshProvidersPatch(options = {}) {
  return options.dshProviders || path.join(dshDir(options), 'providers.yml');
}

function dshOverlayPath(id, options = {}) {
  return options.dshOverlay || path.join(dshDir(options), 'runs', `${id}.yml`);
}

// `explabs/deepseek-v4.1-flash` -> { provider, model }; a bare id keeps the
// explabs route, which is the only DeepSeek route roostr ships.
function splitDshModel(model) {
  const raw = typeof model === 'string' && model.trim() ? model.trim() : DSH_DEFAULT_MODEL;
  const slash = raw.indexOf('/');
  if (slash > 0) return { provider: raw.slice(0, slash), model: raw.slice(slash + 1) };
  return { provider: 'explabs', model: raw };
}

function dshOverlayYaml(model, effort) {
  const { provider, model: name } = splitDshModel(model);
  const lines = [
    '- id: agent-default-model',
    '  config:',
    `    provider: ${provider}`,
    `    model: ${name}`,
  ];
  if (effort) lines.push(`    reasoningEffort: ${effort}`);
  return `${lines.join('\n')}\n`;
}

// Write the per-run selection overlay (provider, model and effort only). The
// file is 0600; the provider overlay and the secret never live here.
function writeDshOverlay(id, model, effort, options = {}) {
  const file = dshOverlayPath(id, options);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, dshOverlayYaml(model, effort), { mode: 0o600 });
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Non-POSIX filesystems have no chmod.
  }
  return file;
}

function dshKeyFile(options = {}) {
  if (options.dshKeyFile) return options.dshKeyFile;
  for (const name of DSH_SECRETS_DIR_ENV) {
    if (process.env[name]) return path.join(process.env[name], DSH_KEY_FILE);
  }
  return path.join(os.homedir(), '.secrets', DSH_KEY_FILE);
}

// The key lives in a 0600 secrets file, never in argv, a log or the ledger. An
// injected options.dshKey lets tests avoid the real file entirely.
function readDshKey(options = {}) {
  if (typeof options.dshKey === 'string' && options.dshKey.trim()) return options.dshKey.trim();
  const file = dshKeyFile(options);
  const raw = fs.readFileSync(file, 'utf8').trim();
  return raw || null;
}

// A git worktree's commits need the shared git dir, which dsh is allowed to
// reach with --add-dir. Resolves `<cwd>/.git` file / relative common dir.
function resolveGitCommonDir(cwd, options = {}) {
  if (options.gitCommonDir) return options.gitCommonDir;
  const run = options.execFileSync || execFileSync;
  try {
    const out = run('git', ['rev-parse', '--git-common-dir'], {
      cwd: cwd || process.cwd(),
      encoding: 'utf8',
      timeout: 4000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const value = String(out || '').trim();
    if (!value) return null;
    return path.isAbsolute(value) ? value : path.resolve(cwd || process.cwd(), value);
  } catch {
    return null;
  }
}

// dsh --json prints NDJSON. Fold the events into the session id, the usage the
// run reported, and the final text. Anything unparseable is skipped.
function parseDshEvents(text) {
  const out = { sessionId: null, usage: null, finalText: null, reason: null };
  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let sawUsage = false;
  for (const line of String(text || '').split(/\r?\n/)) {
    const raw = line.trim();
    if (!raw || raw[0] !== '{') continue;
    let ev;
    try {
      ev = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!ev || typeof ev !== 'object') continue;
    if (ev.sessionId != null && out.sessionId == null) out.sessionId = String(ev.sessionId);
    const usage = ev.usage && typeof ev.usage === 'object' ? ev.usage : null;
    if (usage) {
      const input = Number(usage.inputTokens ?? usage.promptTokens ?? usage.input_tokens);
      const output = Number(usage.outputTokens ?? usage.completionTokens ?? usage.output_tokens);
      const total = Number(usage.totalTokens ?? usage.total_tokens);
      if (Number.isFinite(input)) { promptTokens += input; sawUsage = true; }
      if (Number.isFinite(output)) { completionTokens += output; sawUsage = true; }
      if (Number.isFinite(total)) totalTokens += total;
    }
    if (ev.type === 'final') {
      if (ev.text != null) out.finalText = String(ev.text);
      if (ev.reason && ev.reason.kind) out.reason = String(ev.reason.kind);
    }
  }
  if (sawUsage) {
    out.usage = {
      promptTokens: Number.isFinite(promptTokens) ? promptTokens : null,
      completionTokens: Number.isFinite(completionTokens) ? completionTokens : null,
      totalTokens: totalTokens > 0 ? totalTokens : (promptTokens + completionTokens || null),
    };
  }
  return out;
}

// Read a bounded slice of a run's log and fold it with parseDshEvents.
function readDshEvents(id, options = {}) {
  if (!id || !ID_RE.test(String(id))) return parseDshEvents('');
  const file = options.logFile || path.join(logsDir(options), `${id}.log`);
  let text = '';
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const max = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : 2 * 1024 * 1024;
      const start = Math.max(0, size - max);
      const len = size - start;
      const buf = Buffer.alloc(len);
      if (len > 0) fs.readSync(fd, buf, 0, len, start);
      text = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return parseDshEvents('');
  }
  return parseDshEvents(text);
}

// Build the argv a headless kind runs under. OpenCode and Kilo use `run` and
// resume with their session id; Claude and Agy take the task positionally.
function buildRunnerCommand(kind, opts = {}) {
  const task = opts.task == null ? '' : String(opts.task);
  const session = opts.session || null;
  const model = opts.model || null;
  const effort = opts.effort || null;
  const args = [];
  let bin;
  switch (kind) {
    case 'opencode':
      bin = 'opencode';
      args.push('run', task);
      if (session) args.push('--session', session);
      if (model) args.push('--model', model);
      break;
    case 'kilo':
      bin = 'kilo';
      args.push('run', task);
      if (session) args.push('--session', session);
      if (model) args.push('--model', model);
      break;
    case 'claude': {
      bin = 'claude';
      // stream-json (which -p only allows with --verbose) writes each event as
      // it happens, so the log grows while the worker runs.
      args.push('-p', task, '--output-format', 'stream-json', '--verbose');
      args.push('--permission-mode', 'acceptEdits');
      // Both flags are variadic, so each list travels as one comma-joined value.
      const allowed = opts.allowedTools || CLAUDE_ALLOWED_TOOLS;
      const disallowed = opts.disallowedTools || CLAUDE_DISALLOWED_TOOLS;
      if (allowed.length) args.push('--allowedTools', allowed.join(','));
      if (disallowed.length) args.push('--disallowedTools', disallowed.join(','));
      if (session) args.push('--resume', session);
      if (model) args.push('--model', model);
      if (effort) args.push('--effort', effort);
      break;
    }
    case 'agy':
      // agy reads the prompt only from --print (or stdin), never positionally.
      // Headless runs must not stall on a permission prompt, so auto mode and
      // the explicit skip flag are both set.
      bin = 'agy';
      args.push('--print', task, '--mode', 'auto', '--dangerously-skip-permissions');
      if (session) args.push('--conversation', session);
      if (model) args.push('--model', model);
      if (effort) args.push('--effort', effort);
      break;
    case 'codex': {
      bin = 'codex';
      if (session) args.push('exec', 'resume', session, task, '--json');
      else args.push('exec', task, '--json');
      if (model) args.push('--model', model);
      const eff = capabilities.effectiveEffort('codex', effort);
      if (eff) args.push('-c', `model_reasoning_effort=${eff}`);
      break;
    }
    case 'dsh': {
      // dsh owns model + effort selection through patch overlays. The provider
      // overlay declares the route; the per-run overlay (written by the caller)
      // picks the model and effort. Commits from a worktree also need the shared
      // git dir, so --add-dir points at the git common dir.
      //
      // The launcher flags (--profile, --patch) must come before the headless
      // app's own args: once an app arg is seen, everything after is app-args.
      bin = 'dsh';
      args.push('--profile', 'headless');
      args.push('--patch', dshProvidersPatch(opts));
      args.push('--patch', dshOverlayPath(opts.id, opts));
      args.push('--json', '--permission-mode', 'workspace-write', '--approval-policy', 'never');
      if (opts.gitCommonDir) args.push('--add-dir', opts.gitCommonDir);
      if (session) args.push('--session-id', session);
      args.push(task);
      break;
    }
    case 't3': {
      // T3 owns the provider session; Roostr still owns the run, registry row
      // and ledger. A provider instance and its options are explicit. A stored
      // session is a thread id, so a resume is a send rather than a new thread.
      // A mac placement keeps the same argv but runs it through ssh on the Mac
      // and maps the project path onto that checkout.
      const remote = opts.placement === 'mac';
      if (remote && !(opts.remote && opts.remote.sshHost)) {
        throw new Error('mac t3 remote needs sshHost (set ROOSTR_T3_REMOTE_HOST or config t3Remote.sshHost)');
      }
      const cwd = remote ? t3remote.mapCwd(opts.cwd, opts.remote) : opts.cwd;
      const threadArgs = session
        ? t3.buildSendArgs(session, task, { json: true })
        : t3.buildStartArgs({
          cwd,
          task,
          title: opts.id,
          provider: opts.t3Provider,
          model,
          option: opts.t3Options,
          worktree: opts.worktree,
          branch: opts.branch,
          json: true,
        });
      if (remote) {
        // An MCP launch already returned a thread, so the worker is the local
        // poller that prints the tail and exits on the thread's final status.
        if (opts.mcpThread && opts.mcpThread.threadId) {
          return t3mcp.threadInvocation({
            threadId: opts.mcpThread.threadId,
            options: opts.mcpOptions || {},
            lines: 200,
          });
        }
        return t3remote.sshInvocation(threadArgs, opts.remote);
      }
      bin = t3.resolveBin(opts);
      args.push(...threadArgs);
      break;
    }
    case 'custom':
      // A testing and custom-worker escape hatch: the caller already knows the
      // exact argv it wants (for example `node -e <script>`).
      bin = opts.bin;
      if (Array.isArray(opts.args)) args.push(...opts.args);
      break;
    default:
      throw new Error(`unknown kind: ${kind}`);
  }
  return { bin, args };
}

function parseVmRss(text) {
  const m = /^VmRSS:\s+(\d+)\s+kB\s*$/m.exec(String(text));
  return m ? Number(m[1]) : null;
}

// Resident size of a pid in KiB, or null once it has exited. Measures the
// full descendant tree via `ram.treeRss`, falling back to /proc/<pid>/status
// on Linux when the pid is not present in the sampled process table.
async function samplePidRssKb(pid, options = {}) {
  const target = Number(pid);
  if (!Number.isInteger(target) || target <= 0) return null;
  const processTable = options.processTable || ram.processTable;
  try {
    const table = await processTable();
    if (table && typeof table.has === 'function') {
      const tree = ram.treeRss(table, target);
      if (tree != null) return tree;
    }
  } catch {
    // Fall through to /proc/<pid>/status on Linux.
  }
  const platform = options.platform || process.platform;
  const readFileSync = options.readFileSync || fs.readFileSync;
  if (platform === 'linux') {
    const procRoot = options.procRoot || '/proc';
    try {
      const status = readFileSync(path.join(procRoot, String(target), 'status'), 'utf8');
      const rss = parseVmRss(status);
      if (rss != null) return rss;
    } catch (e) {
      if (e && e.code === 'ENOENT') return null;
    }
  }
  return null;
}

// registry.json is written directly so the runner stands on its own in its
// worktree and works whether or not src/registry.js is present. Reads accept
// both a bare array of workers and an object with a `workers` array, and writes
// preserve whichever container the file already used.
function readRegistry(file) {
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { workers: [], container: 'object', extra: {} };
  }
  if (Array.isArray(doc)) return { workers: doc, container: 'array', extra: {} };
  if (doc && Array.isArray(doc.workers)) {
    const extra = { ...doc };
    delete extra.workers;
    return { workers: doc.workers, container: 'object', extra };
  }
  return {
    workers: [],
    container: 'object',
    extra: doc && typeof doc === 'object' ? doc : {},
  };
}

function writeRegistry(file, workers, container = 'object', extra = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const doc = container === 'array' ? workers : { ...extra, workers };
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Non-POSIX filesystems have no chmod; the mode above still applied.
  }
}

function upsertWorker(entry, options = {}) {
  const file = registryFile(options);
  return fileState.withFileLock(file, () => {
    const { workers, container, extra } = readRegistry(file);
    const idx = workers.findIndex((w) => w && w.id === entry.id);
    if (idx >= 0) {
      const old = { ...workers[idx] };
      // A new run under a reused id has not exited yet.
      if (entry.runId && old.runId !== entry.runId) {
        delete old.exitCode;
        delete old.exitOutcomeRecorded;
      }
      workers[idx] = { ...old, ...entry };
    } else workers.push(entry);
    writeRegistry(file, workers, container, extra);
    return entry;
  });
}

function newRunId(kind) {
  const base = String(kind || 'run').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 24) || 'run';
  return `${base}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

// A plain space-joined argv, the same shape `ps` prints, so the governor can
// match a live process against what the board shows.
function commandString(bin, args) {
  return [bin, ...args].map((p) => String(p)).join(' ');
}

// The environment a worker process gets: the allow-listed part of the parent's
// (see tools/capabilities.js), plus the two markers. A marker inherited from a
// parent worker is overwritten with this run's id.
function workerEnv(base, runId, { kind, pass } = {}) {
  return {
    ...capabilities.allowedEnv(kind, base || {}, pass),
    ROOSTR_WORKER: '1',
    ROOSTR_RUN_ID: String(runId || ''),
  };
}

// Open the log, spawn detached with stdin on /dev/null and stdout/stderr on the
// log, drop the parent's handle, and register the run.
async function spawnHeadless(opts = {}, deps = {}) {
  const placement = opts.placement || 'ovh';
  if (placement !== 'ovh' && placement !== 'mac') {
    return { error: `placement must be ovh or mac (got ${placement})` };
  }
  if (placement === 'mac' && !opts.placementReason) {
    return { error: 'mac placement requires placementReason' };
  }

  // A local worker starts only when the host can carry it. A resume of a worker
  // that already ran (`ungoverned`) and a mac placement (another machine's RAM)
  // skip the gate; `--ignore-governor` and ROOSTR_GOVERNOR=off are the overrides.
  if (placement === 'ovh' && opts.ungoverned !== true) {
    const gate = governor.checkCapacity({
      config: deps.governorConfig,
      sample: deps.hostSample,
      env: deps.env,
    });
    if (!gate.allowed) {
      return {
        error: `host is full: ${gate.reason}. Wait and retry, or pass --ignore-governor`,
        held: true,
      };
    }
  }

  const kind = opts.kind;
  const now = deps.now ? deps.now() : new Date();
  const when = now.toISOString();
  const id = opts.id && ID_RE.test(String(opts.id)) ? String(opts.id) : newRunId(kind);

  // A mac t3 run has no local thread: the worker is the ssh process and the row
  // carries the remote host and the mapped project path. Everything else is
  // unchanged OVH behaviour.
  let remote = null;
  let rowCwd = opts.cwd || process.cwd();
  let spawnCwd = opts.cwd || process.cwd();
  if (placement === 'mac' && kind === 't3') {
    remote = opts.remote && opts.remote.sshHost ? opts.remote : t3remote.settings(opts);
    if (!remote.sshHost) {
      return { error: 't3 remote needs sshHost (set ROOSTR_T3_REMOTE_HOST or config t3Remote.sshHost)' };
    }
    // The project path must land inside the Mac checkout. An explicit cwd
    // outside cwdMap is refused here, before the ssh process starts, so a local
    // path is never silently handed to the Mac. An implicit cwd (the launch
    // directory) is left to the existing non-strict mapping.
    const explicitCwd = typeof opts.cwd === 'string' && opts.cwd.trim() !== '';
    try {
      rowCwd = t3remote.mapPath(spawnCwd, remote, { strict: explicitCwd });
    } catch (e) {
      return { error: e.message };
    }
    opts = { ...opts, remote };
  }

  // MCP is tried only for a mac placement, only when the stored transport says
  // so, and only when the token file is readable. A failed call falls back to
  // ssh exactly once and the reason is kept for the row and the log.
  let transport = 'ssh';
  let transportFallback = null;
  let mcpThread = null;
  let mcpOptions = null;
  if (placement === 'mac' && kind === 't3') {
    const choice = opts.transport === 'mcp' || opts.transport === 'ssh'
      ? { transport: opts.transport, reason: opts.transportReason || `transport is ${opts.transport}` }
      : t3remote.transportFor(opts.remote || opts);
    if (choice.transport === 'mcp') {
      mcpOptions = t3remote.mcpOptions(remote, { fetch: (deps && deps.mcpFetch) || opts.mcpFetch });
      try {
        const launched = opts.session
          ? await t3mcp.send(opts.session, opts.task, mcpOptions)
          : await t3mcp.launch({
            project: rowCwd,
            title: id,
            provider: opts.t3Provider,
            model: opts.model,
            task: opts.task,
            option: opts.t3Options,
          }, mcpOptions);
        mcpThread = { threadId: opts.session || launched.threadId, link: (launched && launched.link) || null };
        transport = 'mcp';
      } catch (e) {
        transport = 'ssh';
        transportFallback = e && e.message ? e.message : String(e);
        remote = { ...remote, transport: 'ssh' };
        opts = { ...opts, remote };
      }
    }
  }
  if (transport === 'mcp') opts = { ...opts, mcpThread, mcpOptions };

  // dsh needs a model + effort overlay and the API key in the child env only.
  // The other CLIs validate their effort here too: a tool that cannot pass one
  // (opencode, kilo) records null, never the requested value.
  let spawnEnv = null;
  if (kind === 'dsh') {
    const model = opts.model || DSH_DEFAULT_MODEL;
    const decision = capabilities.validateEffort('dsh', model, opts.effort);
    if (decision.error) return { error: decision.error };
    writeDshOverlay(id, model, decision.effort, opts);
    let key;
    try {
      key = readDshKey(opts);
    } catch (e) {
      return { error: `dsh cannot read ${dshKeyFile(opts)}: ${e.message}` };
    }
    if (!key) return { error: `dsh needs an API key in ${dshKeyFile(opts)}` };
    spawnEnv = { ...process.env, EXPLABS_API_KEY: key };
    opts = {
      ...opts,
      id,
      model,
      effort: decision.effort,
      gitCommonDir: resolveGitCommonDir(spawnCwd, opts),
    };
  } else if (kind !== 't3' && kind !== 'custom') {
    const decision = capabilities.validateEffort(kind, opts.model, opts.effort);
    if (decision.status === 'unsupported' || decision.status === 'invalid') {
      return { error: decision.error };
    }
    opts = { ...opts, effort: decision.effort };
  }

  if (kind === 'claude') {
    const lists = config.loadConfig().config.claude;
    opts = {
      ...opts,
      allowedTools: opts.allowedTools || lists.allowedTools,
      disallowedTools: opts.disallowedTools || lists.disallowedTools,
    };
  }

  let built;
  try {
    built = buildRunnerCommand(kind, opts);
  } catch (e) {
    return { error: e.message };
  }
  if (!built.bin) return { error: `kind ${kind} has no binary to run` };
  const { bin, args } = built;

  const dir = logsDir(opts);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const logFile = opts.logFile || path.join(dir, `${id}.log`);
  let logFd;
  try {
    logFd = fs.openSync(logFile, 'a', 0o600);
  } catch (e) {
    return { error: `cannot open log ${logFile}: ${e.message}` };
  }
  try {
    fs.chmodSync(logFile, 0o600);
  } catch {
    // Non-POSIX filesystems have no chmod.
  }
  if (transportFallback) {
    try {
      fs.writeSync(logFd, `${when} roostr: mcp unavailable (${transportFallback}); using ssh\n`);
    } catch {
      // The log line is advisory.
    }
  }

  const exitFile = `${logFile}.exit`;
  try {
    fs.rmSync(exitFile, { force: true });
  } catch {
    // A stale exit code is removed before the run.
  }
  const spawnBin = process.execPath;
  const spawnArgs = [path.join(__dirname, 'supervise.js'), '--exit', exitFile, '--', bin, ...args];

  const spawnFn = deps.spawn || spawn;
  const spawnOpts = {
    cwd: spawnCwd,
    detached: true,
    stdio: ['ignore', logFd, logFd],
    shell: false,
  };
  // Every spawned worker is marked, whatever path started it (dispatch, run,
  // daemon, approval resume, a mac ssh or MCP poller). The CLI refuses the
  // human-only commands when ROOSTR_WORKER is set. The run id falls back to the
  // worker id for callers that have no ledger run.
  spawnOpts.env = workerEnv(spawnEnv || process.env, opts.runId || id, {
    kind,
    pass: config.loadConfig().config.workerEnv.pass,
  });
  let child;
  try {
    child = spawnFn(spawnBin, spawnArgs, spawnOpts);
  } catch (e) {
    try {
      fs.closeSync(logFd);
    } catch {
      // The descriptor is already gone.
    }
    return { error: `spawn ${bin}: ${e.message}` };
  }
  // Attach a listener so an async spawn failure cannot crash the parent.
  child.on('error', () => {});
  // The child owns its own duplicate of the descriptor now.
  try {
    fs.closeSync(logFd);
  } catch {
    // Already closed.
  }
  if (!child || !child.pid) return { error: `spawn ${bin}: no pid` };
  child.unref();

  const sample = deps.samplePidRssKb || samplePidRssKb;
  let rssKb = null;
  try {
    rssKb = await sample(child.pid, opts);
  } catch {
    rssKb = null;
  }

  const command = commandString(bin, args);

  // T3 prints its JSON only when the run ends, so the thread id is found by the
  // unique title instead. This is bounded: a start that never registers a
  // thread still returns, and refresh retries by title later.
  let threadId = mcpThread ? mcpThread.threadId : null;
  let threadLink = mcpThread ? mcpThread.link : null;
  if (kind === 't3' && !opts.session && !mcpThread) {
    for (let attempt = 0; attempt < 8 && !threadId; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 250));
      const found = await t3.findThreadByTitle(id, {
        cwd: opts.cwd,
        remote: remote || undefined,
        execFile: deps.execFile,
        fetch: deps.mcpFetch,
      });
      if (found && found.id) {
        threadId = found.id;
        threadLink = found.link;
      }
    }
  }

  const envThreadId = process.env.T3CODE_THREAD_ID || null;
  const parentId = opts.parentId || opts.parent
    || (!opts.orchestrator && (!opts.owner || opts.owner === 't3') && envThreadId ? `t3:thread:${envThreadId}` : null);

  const entry = {
    id,
    runId: opts.runId || null,
    name: typeof opts.name === 'string' && opts.name.trim() ? opts.name.trim() : null,
    owner: opts.owner || null,
    orchestrator: opts.orchestrator || null,
    parentId,
    host: opts.host || (placement === 'mac' ? 'mac' : 'ovh'),
    task: opts.task || null,
    session: opts.session || threadId || null,
    threadLink: threadLink || null,
    kind: kind || 'custom',
    pid: child.pid,
    command,
    cwd: rowCwd,
    rssKb,
    state: 'working',
    mode: 'headless',
    logFile,
    placement,
    placementReason: opts.placementReason || null,
    remoteHost: remote ? remote.sshHost : null,
    transport,
    transportFallback,
    mcpUrl: transport === 'mcp' ? remote.mcpUrl : null,
    environmentId: transport === 'mcp' ? (remote.environmentId || null) : null,
    tokenFile: transport === 'mcp' ? (remote.tokenFile || null) : null,
    localCwd: remote ? spawnCwd : null,
    model: opts.model || null,
    effort: opts.effort || null,
    effortSupported: capabilities.capabilityPassesEffort(capabilities.getCapability(kind)),
    t3Provider: opts.t3Provider || null,
    t3Options: opts.kind === 't3' && opts.t3Options ? [...opts.t3Options] : null,
    skills: Array.isArray(opts.skills)
      ? opts.skills.filter((s) => s && s.name).slice(0, 3).map((s) => ({
        name: String(s.name),
        hash: typeof s.hash === 'string' ? s.hash : null,
        bytes: Number(s.bytes) || 0,
        file: s.path || s.file || null,
      }))
      : null,
    skillsRead: Array.isArray(opts.skills)
      ? Object.fromEntries(opts.skills.filter((s) => s && s.name).slice(0, 3).map((s) => [String(s.name), false]))
      : null,
    lastHeartbeat: when,
    startedAt: when,
    updatedAt: when,
    source: 'reported',
  };
  const write = deps.upsertWorker || upsertWorker;
  write(entry, opts);

  return { id, pid: child.pid, command, logFile, state: 'working' };
}

// The path a run's log lives at, before it is known to exist.
function logFileFor(id, options = {}) {
  if (!id || !ID_RE.test(String(id))) return null;
  return path.join(logsDir(options), `${id}.log`);
}

// The last `lines` lines of a run's log. Bounded to the tail so a noisy run
// never drags the whole file into memory.
function tailLog(id, lines = 40, options = {}) {
  if (!id || !ID_RE.test(String(id))) return '';
  const file = path.join(logsDir(options), `${id}.log`);
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return '';
  }
  try {
    const size = fs.fstatSync(fd).size;
    const max = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : 256 * 1024;
    const start = Math.max(0, size - max);
    const len = size - start;
    const buf = Buffer.alloc(len);
    if (len > 0) fs.readSync(fd, buf, 0, len, start);
    const rows = buf.toString('utf8').split('\n');
    if (rows.length && rows[rows.length - 1] === '') rows.pop();
    const n = Number.isFinite(lines) && lines > 0 ? Math.floor(lines) : 40;
    return rows.slice(Math.max(0, rows.length - n)).join('\n');
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Already closed.
    }
  }
}

// A bounded head-or-tail read used only by compliance checks. The skills pointer
// sits in the echoed prompt near the start, so the head matters as much as the
// tail: 512 KB from the top is enough for any prompt and a short run log.
function readLogHead(id, options = {}) {
  if (!id || !ID_RE.test(String(id))) return '';
  const file = path.join(logsDir(options), `${id}.log`);
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return '';
  }
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 512 * 1024);
    const buf = Buffer.alloc(len);
    if (len > 0) fs.readSync(fd, buf, 0, len, 0);
    return buf.toString('utf8').replace(/\\/g, '/');
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Already closed.
    }
  }
}

// `skillsRead` starts with every attached skill false. A log line mentioning
// `<name>/SKILL.md` marks that one true. A name already true stays true because
// a worker may open the file once and the log may rotate its head later.
function detectSkillsRead(logText, skills, previous = {}) {
  const out = {};
  for (const s of skills || []) {
    if (s && s.name) out[s.name] = previous[s.name] === true;
  }
  const text = String(logText || '').replace(/\\/g, '/');
  for (const s of skills || []) {
    if (!s || !s.name || out[s.name]) continue;
    const needles = [`${s.name}/SKILL.md`];
    if (s.file) needles.push(String(s.file).replace(/\\/g, '/'));
    if (needles.some((n) => text.includes(n))) out[s.name] = true;
  }
  return out;
}

function skillsWindowOpen(startedAt, now = new Date()) {
  const started = Date.parse(startedAt);
  if (!Number.isFinite(started)) return true;
  return now.getTime() - started <= SKILLS_WINDOW_MS;
}

// T3 prints a provider refusal and exits within a second or two. Watch the
// fresh log briefly so `roostr run` can report the server's own words and exit 2
// instead of leaving a row that looks healthy. Bounded and best effort.
const PROVIDER_WINDOW_MS = 3000;

async function watchStart(logFile, options = {}) {
  const ms = Number(options.ms) >= 0 ? Number(options.ms) : PROVIDER_WINDOW_MS;
  const deadline = Date.now() + ms;
  for (;;) {
    let text = '';
    try {
      text = fs.readFileSync(logFile, 'utf8').slice(-8192);
    } catch {
      // The parent opened the file before spawning, so this is rare.
    }
    const info = t3.providerError(text);
    if (info) return info;
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// Heartbeat every running headless run against the live process table: refresh
// RSS while the pid lives, close it out once the pid is gone.
async function refreshHeadless(options = {}) {
  const file = registryFile(options);
  const { workers, container, extra } = readRegistry(file);
  const processTable = options.processTable || ram.processTable;
  let table;
  try {
    table = await processTable();
  } catch {
    table = new Map();
  }
  const now = options.now ? options.now() : new Date();
  const when = now.toISOString();
  const result = { checked: 0, alive: 0, done: 0, failed: 0, workers: [] };
  let changed = false;
  for (const w of workers) {
    if (!w || w.mode !== 'headless') continue;

    // dsh reports its session id and token usage as NDJSON. Fold both back onto
    // the row so resume works and reportsTokens has data behind it.
    if (w.kind === 'dsh') {
      const parsed = readDshEvents(w.id, options);
      if (parsed.sessionId && w.session !== parsed.sessionId) {
        w.session = parsed.sessionId;
        changed = true;
      }
      if (parsed.usage && (!w.usage || w.usage.totalTokens !== parsed.usage.totalTokens)) {
        w.usage = parsed.usage;
        changed = true;
      }
    }

    // Attachment compliance: within two minutes of spawn, look for each
    // attached `<name>/SKILL.md` in the log. A skill still unread stays false.
    // Checked even for a finished run, since a short run can end before the
    // first heartbeat sees it. Each transition is appended to the library
    // compliance trail with the pointer and hash; when the window closes the
    // remaining reads are recorded once as final.
    if (Array.isArray(w.skills) && w.skills.length && skillsWindowOpen(w.startedAt, now)) {
      const text = readLogHead(w.id, options);
      const next = detectSkillsRead(text, w.skills, w.skillsRead || {});
      const previous = w.skillsRead || {};
      const lib = options.skillLibrary || skillLibrary.defaultLibrary;
      for (const skill of w.skills) {
        if (!skill || !skill.name) continue;
        const value = next[skill.name] === true;
        if (w.skillsComplianceAt && previous[skill.name] === value) continue;
        try {
          lib.recordCompliance({
            at: when,
            runId: w.runId || w.id,
            name: skill.name,
            hash: skill.hash,
            path: skill.file || '',
            read: value,
          });
        } catch {
          // Compliance is evidence, never a heartbeat failure.
        }
      }
      w.skillsComplianceAt = when;
      if (JSON.stringify(next) !== JSON.stringify(w.skillsRead)) {
        w.skillsRead = next;
        changed = true;
      }
    } else if (Array.isArray(w.skills) && w.skills.length && !w.skillsComplianceFinal && !skillsWindowOpen(w.startedAt, now)) {
      const lib = options.skillLibrary || skillLibrary.defaultLibrary;
      for (const skill of w.skills) {
        if (!skill || !skill.name) continue;
        try {
          lib.recordCompliance({
            at: when,
            runId: w.runId || w.id,
            name: skill.name,
            hash: skill.hash,
            path: skill.file || '',
            read: (w.skillsRead || {})[skill.name] === true,
            final: true,
          });
        } catch {
          // As above.
        }
      }
      w.skillsComplianceFinal = true;
      changed = true;
    }

    if (TERMINAL_STATES.has(w.state)) {
      if (w.runId && !w.exitOutcomeRecorded) {
        recordExitOutcome(w, { state: w.state, exitCode: w.exitCode, late: true, now, ledgerFile: options.ledgerFile });
        changed = true;
      }
      continue;
    }
    result.checked += 1;

    // A t3 worker's truth is the thread, not the local CLI pid: killing the CLI
    // detaches and the server-side turn keeps going. Status is authoritative.
    // A mac row has no local state, so both lookups go back through ssh.
    if (w.kind === 't3') {
      let remoteOpts = {};
      if (w.remoteHost) {
        remoteOpts = {
          remote: t3remote.settings({
            t3Remote: {
              sshHost: w.remoteHost,
              transport: w.transport || 'ssh',
              mcpUrl: w.mcpUrl || '',
              environmentId: w.environmentId || '',
              tokenFile: w.tokenFile || '',
            },
          }),
          onFallback: (note) => {
            remoteOpts.remote = { ...remoteOpts.remote, transport: 'ssh' };
            if (w.transport === 'ssh') return;
            w.transport = 'ssh';
            w.transportFallback = note.error || note.reason;
            changed = true;
          },
          fetch: options.mcpFetch,
        };
      }
      let threadId = w.session;
      if (!threadId) {
        const found = await t3.findThreadByTitle(w.id, { cwd: w.cwd, ...remoteOpts });
        if (found && found.id) {
          threadId = found.id;
          w.session = found.id;
          w.threadLink = found.link || w.threadLink || null;
        }
      }
      if (threadId) {
        const st = await t3.threadStatus(threadId, remoteOpts);
        if (st) {
          if (st.link && !w.threadLink) w.threadLink = st.link;
          const mapped = st.blocked
            ? 'waiting-approval'
            : st.status === 'failed' || st.status === 'stopped' ? 'failed'
              : st.status === 'done' || st.status === 'complete' || st.status === 'completed' || st.status === 'settled' ? 'done'
                : 'working';
          w.state = mapped;
          if (mapped === 'done') {
            const parsed = t3.parseThreadResult(tailLog(w.id));
            if (parsed && parsed.usage) w.usage = parsed.usage;
            if (parsed && parsed.costUsd != null) w.costUsd = parsed.costUsd;
          }
          w.rssKb = mapped === 'working' ? (w.pid ? ram.treeRss(table, w.pid) : null) : 0;
          w.updatedAt = when;
          w.lastHeartbeat = when;
          if (mapped === 'failed') result.failed += 1;
          else if (mapped === 'done') result.done += 1;
          else result.alive += 1;
          if (TERMINAL_STATES.has(w.state)) {
            recordExitOutcome(w, { state: w.state, t3Status: st.status, now, ledgerFile: options.ledgerFile });
          }
          changed = true;
          result.workers.push({ id: w.id, pid: w.pid || null, state: w.state, rssKb: w.rssKb });
          continue;
        }
      }
    }

    const rss = w.pid ? ram.treeRss(table, w.pid) : null;
    let code = w.exitCode;
    let alive = rss != null;
    if (!alive) {
      if (typeof code !== 'number') {
        try {
          const exitFile = w.logFile
            ? `${w.logFile}.exit`
            : path.join(logsDir(options), `${w.id}.log.exit`);
          const raw = fs.readFileSync(exitFile, 'utf8').trim();
          if (/^\d+$/.test(raw)) code = Number(raw);
        } catch {
          // No code yet.
        }
      }
      // A failed or partial process table is not death: probe the pid, and
      // without an exit code the supervisor's process group too.
      if (w.pid) {
        alive = Boolean((options.processAlive || ram.pidAlive)(w.pid))
          || (typeof code !== 'number' && Boolean((options.groupAlive || ram.groupAlive)(w.pid)));
      }
    }
    if (alive) {
      if (rss != null) w.rssKb = rss;
      w.lastHeartbeat = when;
      w.updatedAt = when;
      result.alive += 1;
    } else {
      if (typeof code === 'number') w.exitCode = code;
      const failed = typeof code === 'number' && code !== 0 && ![129, 130, 143].includes(code);
      w.state = failed ? 'failed' : 'done';
      w.rssKb = 0;
      w.updatedAt = when;
      if (failed) result.failed += 1;
      else result.done += 1;
    }
    if (TERMINAL_STATES.has(w.state)) {
      recordExitOutcome(w, { state: w.state, exitCode: w.exitCode, now, ledgerFile: options.ledgerFile });
    }
    changed = true;
    result.workers.push({ id: w.id, pid: w.pid || null, state: w.state, rssKb: w.rssKb });
  }
  if (changed) {
    // The loop awaited thread status, so merge under the lock against a fresh
    // read instead of holding it across every network call.
    fileState.withFileLock(file, () => {
      const fresh = readRegistry(file);
      for (const w of workers) {
        const at = fresh.workers.findIndex((x) => x && x.id === w.id);
        if (at >= 0) fresh.workers[at] = { ...fresh.workers[at], ...w };
      }
      writeRegistry(file, fresh.workers, fresh.container, fresh.extra);
    });
  }
  return result;
}

function parseRunArgs(argv) {
  const o = {
    kind: null, cwd: null, task: null, owner: null, orchestrator: null, parentId: null, host: null,
    model: null, effort: null, session: null, placement: null, placementReason: null,
    id: null, logFile: null, json: false, help: false,
    t3Provider: null, t3Options: [], worktree: null, branch: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--json') o.json = true;
    else if (a === '-h' || a === '--help') o.help = true;
    else if (a === '--kind') {
      o.kind = next();
      if (!o.kind) return { error: '--kind needs a value' };
    } else if (a === '--cwd') {
      o.cwd = next();
      if (!o.cwd) return { error: '--cwd needs a path' };
    } else if (a === '--task') {
      o.task = next();
      if (o.task == null) return { error: '--task needs text' };
    } else if (a === '--owner') {
      o.owner = next();
      if (!o.owner) return { error: '--owner needs a name' };
    } else if (a === '--orchestrator') {
      o.orchestrator = next();
      if (!o.orchestrator) return { error: '--orchestrator needs a name' };
    } else if (a === '--parent') {
      o.parentId = next();
      if (!o.parentId) return { error: '--parent needs an id' };
    } else if (a === '--host') {
      o.host = next();
      if (!o.host) return { error: '--host needs a value' };
    } else if (a === '--model' || a === '-m') {
      o.model = next();
      if (!o.model) return { error: '--model needs a value' };
    } else if (a === '--effort' || a === '-e') {
      o.effort = next();
      if (!o.effort) return { error: '--effort needs a value' };
    } else if (a === '--session' || a === '-s') {
      o.session = next();
      if (!o.session) return { error: '--session needs an id' };
    } else if (a === '--t3-provider') {
      o.t3Provider = next();
      if (!o.t3Provider) return { error: '--t3-provider needs a provider id' };
    } else if (a === '--t3-option') {
      const value = next();
      if (!value) return { error: '--t3-option needs id=value' };
      if (!/^[^=\s]+=\S+$/.test(value)) return { error: '--t3-option must be id=value' };
      o.t3Options.push(value);
    } else if (a === '--worktree') {
      o.worktree = next();
      if (!o.worktree) return { error: '--worktree needs a ref' };
    } else if (a === '--branch') {
      o.branch = next();
      if (!o.branch) return { error: '--branch needs a name' };
    } else if (a === '--placement') {
      o.placement = next();
      if (o.placement !== 'ovh' && o.placement !== 'mac') {
        return { error: '--placement must be ovh or mac' };
      }
    } else if (a === '--mac-reason' || a === '--placement-reason') {
      o.placementReason = next();
      if (!o.placementReason) return { error: `${a} needs a reason` };
    } else if (a === '--ignore-governor') {
      o.ungoverned = true;
    } else if (a === '--id') {
      o.id = next();
      if (!o.id || !ID_RE.test(o.id)) return { error: '--id must be 1-64 of A-Za-z0-9_.:-' };
    } else if (a === '--log-file') {
      o.logFile = next();
      if (!o.logFile) return { error: '--log-file needs a path' };
    } else if (a === '--bin') {
      o.bin = next();
      if (!o.bin) return { error: '--bin needs a path' };
    } else {
      return { error: `unknown option ${a}` };
    }
  }
  return o;
}

function runLogs(argv, options, out, err) {
  let id = null;
  let lines = 40;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--lines' || a === '-n') {
      lines = Number(argv[++i]);
      if (!Number.isFinite(lines) || lines <= 0) {
        err.write('roostr run logs: --lines needs a positive number\n');
        return 2;
      }
    } else if (a === '--json') {
      json = true;
    } else if (a === '-h' || a === '--help') {
      out.write(`${USAGE}\n`);
      return 0;
    } else if (!id && !a.startsWith('-')) {
      id = a;
    } else {
      err.write(`roostr run logs: unknown option ${a}\n`);
      return 2;
    }
  }
  if (!id) {
    err.write(`roostr run logs: <id> is required\n${USAGE}\n`);
    return 2;
  }
  const text = tailLog(id, lines, options);
  const logFile = logFileFor(id, options);
  if (json) out.write(`${JSON.stringify({ id, lines, logFile, text }, null, 2)}\n`);
  else {
    err.write(`log: ${logFile}\n`);
    out.write(text ? `${text}\n` : '');
  }
  return 0;
}

async function runRefresh(argv, options, out, err) {
  let json = false;
  for (const a of argv) {
    if (a === '--json') json = true;
    else if (a === '-h' || a === '--help') {
      out.write(`${USAGE}\n`);
      return 0;
    } else {
      err.write(`roostr run refresh: unknown option ${a}\n`);
      return 2;
    }
  }
  const result = await refreshHeadless(options);
  if (json) out.write(`${JSON.stringify(result, null, 2)}\n`);
  else out.write(`checked ${result.checked} headless run(s): ${result.alive} alive, ${result.done} done, ${result.failed} failed\n`);
  return 0;
}

async function main(argv = [], options = {}) {
  const out = options.stdout || process.stdout;
  const err = options.stderr || process.stderr;
  const sub = argv[0];
  if (sub === 'logs') return runLogs(argv.slice(1), options, out, err);
  if (sub === 'refresh') return runRefresh(argv.slice(1), options, out, err);

  const o = parseRunArgs(argv);
  if (o.help) {
    out.write(`${USAGE}\n`);
    return 0;
  }
  if (o.error) {
    err.write(`roostr run: ${o.error}\n${USAGE}\n`);
    return 2;
  }
  if (!o.kind) {
    err.write(`roostr run: --kind is required\n${USAGE}\n`);
    return 2;
  }
  if (!KINDS.includes(o.kind)) {
    err.write(`roostr run: --kind must be one of: ${KINDS.join(', ')}\n`);
    return 2;
  }
  const effortRequested = o.effort ? String(o.effort).toLowerCase() : null;
  // Refuse an effort the model cannot honour, and never silently drop one the
  // tool cannot pass: opencode/kilo record null with a warning.
  if (o.kind !== 't3' && o.kind !== 'custom') {
    const model = o.model || (o.kind === 'dsh' ? DSH_DEFAULT_MODEL : null);
    const decision = capabilities.validateEffort(o.kind, model, o.effort);
    if (decision.status === 'unsupported' || decision.status === 'invalid') {
      err.write(`roostr run: ${decision.error}\n`);
      return 2;
    }
    if (decision.warning) err.write(`roostr run: warning: ${decision.warning}\n`);
    o.effort = decision.effort;
    if (o.kind === 'dsh' && !o.model) o.model = model;
  }
  if (o.kind !== 'custom' && !o.task) {
    err.write(`roostr run: --task is required for ${o.kind}\n`);
    return 2;
  }
  if (o.kind === 't3') {
    if (!o.t3Provider) {
      err.write(`roostr run: --t3-provider is required for t3\n${USAGE}\n`);
      return 2;
    }
  }
  // Mac work runs the remote t3, so the local binary is not the prerequisite.
  // The link is: a missing host is a clear failure and an offline Mac is
  // reported verbatim. A local run behaves exactly as before.
  if (o.kind === 't3' && o.placement === 'mac') {
    const remoteSettings = t3remote.settings(options);
    if (!remoteSettings.sshHost) {
      err.write('roostr run: t3 remote needs sshHost (set ROOSTR_T3_REMOTE_HOST or config t3Remote.sshHost)\n');
      return 2;
    }
    // An explicit mcp transport is health-checked first. A failure is reported
    // and the run continues over ssh, so the fallback is never silent.
    const choice = t3remote.transportFor(remoteSettings);
    if (choice.transport === 'mcp') {
      const h = await t3mcp.health(t3remote.mcpOptions(remoteSettings, { fetch: options.mcpFetch }));
      if (h.ok) {
        o.transport = 'mcp';
        o.transportReason = 'mcp';
      } else {
        o.transport = 'ssh';
        o.transportReason = h.error;
        err.write(`roostr run: mcp unavailable (${h.error}); using ssh\n`);
      }
    } else {
      o.transport = 'ssh';
      if (remoteSettings.transport === 'mcp') {
        o.transportReason = choice.reason;
        err.write(`roostr run: mcp requested but ${choice.reason}; using ssh\n`);
      }
    }
    const detail = await t3remote.probeDetail({ ...options, t3Remote: remoteSettings });
    if (!detail.online) {
      err.write(`roostr run: mac offline${detail.stderr ? `: ${detail.stderr}` : ''}\n`);
      return 2;
    }
    const remote = await t3remote.preflight({ ...options, t3Remote: remoteSettings });
    if (!remote.ok) {
      err.write(`roostr run: remote t3: ${remote.stderr || 'preflight failed'}\n`);
      return 2;
    }
    const sup = await t3.supported({ t3Version: remote.stdout });
    if (!sup.ok) {
      err.write(`roostr run: remote t3 ${sup.version} is older than the supported ${sup.min}; run t3 update on the Mac\n`);
      return 2;
    }
    o.remote = { ...remoteSettings, transport: o.transport };
  } else if (o.kind === 't3') {
    if (!(await t3.isAvailable(options))) {
      err.write('roostr run: t3 is not available (install T3 Code or set T3_BIN_PATH)\n');
      return 2;
    }
    const sup = await t3.supported(options);
    if (!sup.ok) {
      err.write(`roostr run: t3 ${sup.version} is older than the supported ${sup.min}; run t3 update\n`);
      return 2;
    }
  }

  // A generated worker id is unique, so it doubles as the run id. A caller's
  // --id can be reused, so that run gets its own.
  const chosenId = o.id;
  o.id = chosenId || newRunId(o.kind);
  o.runId = chosenId ? ledger.newRunId() : o.id;
  const at = new Date().toISOString();
  const spawned = await spawnHeadless(o, options);
  if (spawned.error) {
    err.write(`roostr run: ${spawned.error}\n`);
    return 2;
  }
  const result = { ...spawned, runId: o.runId };
  try {
    ledger.recordSpawn({
      runId: o.runId,
      at,
      paneId: result.id,
      // The ledger never stores a prompt, only the id.
      task: result.id,
      describe: o.task,
      tool: o.kind,
      model: o.model,
      // t3 and custom skip the effort check above, so unknown values are dropped.
      effort: config.EFFORTS.includes(effortRequested) ? effortRequested : null,
      t3Options: o.t3Options,
    }, options.ledgerFile);
  } catch (e) {
    err.write(`roostr run: warning: spawn row not written: ${e.message}\n`);
  }
  // A provider that is disabled or a model that is not advertised fails inside
  // the worker, not in the argv. Report the server text and the setting to fix.
  const provider = await watchStart(result.logFile, { ms: options.providerWindowMs });
  if (provider) {
    err.write(`roostr run: ${t3.formatProviderError(provider)}\nlog: ${result.logFile}\n`);
    return 2;
  }
  if (o.json) out.write(`${JSON.stringify(result, null, 2)}\n`);
  else out.write(`started ${result.id} pid ${result.pid} (headless)\nlog: ${result.logFile}\n`);
  return 0;
}

module.exports = {
  KINDS,
  USAGE,
  CLAUDE_ALLOWED_TOOLS,
  CLAUDE_DISALLOWED_TOOLS,
  DSH_DEFAULT_MODEL,
  parseRunArgs,
  logsDir,
  registryFile,
  logFileFor,
  buildRunnerCommand,
  dshDir,
  dshProvidersPatch,
  dshOverlayPath,
  dshOverlayYaml,
  writeDshOverlay,
  dshKeyFile,
  readDshKey,
  resolveGitCommonDir,
  parseDshEvents,
  readDshEvents,
  parseVmRss,
  samplePidRssKb,
  readRegistry,
  writeRegistry,
  spawnHeadless,
  workerEnv,
  tailLog,
  detectSkillsRead,
  skillsWindowOpen,
  watchStart,
  KILLED_EXIT_CODES,
  exitOutcomeFor,
  recordExitOutcome,
  refreshHeadless,
  main,
};

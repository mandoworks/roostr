'use strict';
// `crew-board tasks [--file <path>] [--crew <file>] [--json]`
//
// Reads the machine readable task list the Head Honcho writes next to the plan.
// The list is the bridge between prose briefs and the board: one row per work
// package, with its kind, owners, brief, report, dependencies and any explicit
// effort or model override. The command validates it and runs the same advisor
// used at spawn time, so a plan can be checked before work starts.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const crypto = require('node:crypto');
const advisor = require('./advisor');
const config = require('./config');
const crewfile = require('./crewfile');
const state = require('./state');
const runner = require('./runner');
const capabilities = require('./tools/capabilities');
const registry = require('./registry');
const t3remote = require('./t3remote');
const ledger = require('./ledger');
const evidence = require('./evidence');
const webhooks = require('./webhooks');
const skillsIndex = require('./skills-index');
const skillsRecommend = require('./skills-recommend');
// Inlined skill text over this many bytes in one brief only warns; nothing is dropped.
const INLINE_WARN_BYTES = 65536;
const wiki = require('./wiki');
const memory = require('./memory');
const governor = require('./governor');
const ram = require('./ram');

const TASK_FILE = path.join('docs', 'orchestration', 'tasks.json');
const STATUSES = ['pending', 'working', 'review', 'done', 'blocked'];
const USAGE = [
  'usage: roostr tasks [--file <path>] [--crew <file>] [--json]',
  '       roostr tasks dispatch [--file <path>] [--root <dir>] [--dry-run] [--max <n>] [--keep-going] [--ignore-governor] [--json]',
  '       roostr tasks approve [--file <path>] [--by <name>] [--owner <name>] [--crew <file>] [--request] [--json]',
  '       roostr tasks verify <task-id> [--file <path>] [--cwd <dir>] [--json]',
  '       roostr tasks accept <task-id> [--file <path>] [--rework N] [--cost N] [--note "<text>"] [--json]',
  '       roostr tasks reject <task-id> [--file <path>] [--rework N] [--note "<text>"] [--json]',
  '       roostr tasks merge <task-id> [--file <path>] [--root <dir>] [--json]',
  '       roostr tasks archive [--file <path>] [--json]',
].join('\n');

const REJECTION_NOTE_MAX = 1000;

function text(v, max = 200) {
  return typeof v === 'string' ? v.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim().slice(0, max) : '';
}

function cleanRejectionNote(v, max = REJECTION_NOTE_MAX) {
  if (typeof v !== 'string') return '';
  const cleaned = v
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > max ? cleaned.slice(0, max).trimEnd() : cleaned;
}

function stringList(v, max = 20) {
  if (!Array.isArray(v)) return null;
  return v.map((x) => text(x, 200)).filter(Boolean).slice(0, max);
}

function taskFile(cwd = process.cwd()) {
  return path.resolve(cwd, TASK_FILE);
}

function load(file = taskFile()) {
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('task list must be a JSON object');
  return raw;
}

// A plan is approved for a hash of what the human read: the plan fields only.
// Dispatch and review write runtime fields (status, runId, worktree, baseSha,
// reworkCount, rejectionNote, attempt, parentRunId, keeperId, acceptedAt, acceptedSha) into the same file; those never drop the gate, so wave
// 2 dispatches on the wave 1 approval. Any edit to a plan field drops it.
const PLAN_TOP_FIELDS = ['version', 'schema', 'plan'];
const PLAN_TASK_FIELDS = [
  'id', 'title', 'kind', 'type', 'brief', 'report', 'owns', 'depends_on', 'tool', 'model',
  'effort', 'fallbacks', 'skills', 'verify', 'placement',
  // Aliases validate() also reads: leaving one out lets it change after approval.
  'owners', 'dependsOn', 'host',
];

// Sorted keys at every depth, so key order in the file never changes the hash.
function canonical(v) {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) if (v[k] !== undefined) out[k] = canonical(v[k]);
    return out;
  }
  return v;
}

function pick(obj, fields) {
  const out = {};
  for (const k of fields) if (obj && Object.prototype.hasOwnProperty.call(obj, k)) out[k] = obj[k];
  return out;
}

// An approval written since ru-plan-approval says it covers the brief text:
// its hash includes a sha256 of every task's brief file (null when the file is
// missing), so editing or deleting a brief after approval drops the gate. An
// older approval without the marker is checked on the plan fields only, and
// dispatch says so; re-approving upgrades it.
const COVERS_BRIEFS = 'briefs';

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

// Brief paths are relative to the repo root (or absolute).
function briefPath(brief, root) {
  return path.resolve(root || process.cwd(), String(brief));
}

function readBrief(brief, root) {
  if (typeof brief !== 'string' || !brief) return null;
  try {
    return fs.readFileSync(briefPath(brief, root), 'utf8');
  } catch {
    return null;
  }
}

// One entry per task in file order: the brief as written and the sha256 of
// its text, or null when it cannot be read.
function briefDigests(raw, root) {
  const list = raw && Array.isArray(raw.tasks) ? raw.tasks : [];
  return list.map((t) => {
    // Cut exactly as validate() cuts it, so the hashed file is the one that runs.
    const brief = t && typeof t === 'object' ? text(t.brief, 240) || null : null;
    const body = brief ? readBrief(brief, root) : null;
    return { brief, sha256: body === null ? null : sha256(body) };
  });
}

// The plan hash. With `options.root` it also covers each brief's text.
function planHash(raw, options = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const body = pick(src, PLAN_TOP_FIELDS);
  body.tasks = Array.isArray(src.tasks)
    ? src.tasks.map((t) => (t && typeof t === 'object' && !Array.isArray(t) ? pick(t, PLAN_TASK_FIELDS) : t))
    : src.tasks;
  if (options && typeof options.root === 'string' && options.root) body.briefs = briefDigests(src, options.root);
  return sha256(JSON.stringify(canonical(body)));
}

// The directory brief paths resolve against for this tasks file.
function briefRoot(file, fallback) {
  return taskRepoRoot(path.resolve(file), fallback);
}

function missingBriefs(raw, root) {
  return briefDigests(raw, root).filter((d) => d.brief && d.sha256 === null).map((d) => d.brief);
}

// `options.root` (or `options.file`, whose repo root is used) is needed to
// check an approval that covers the briefs.
function approvalStatus(raw, options = {}) {
  const approval = raw && raw.approval;
  if (!approval || approval.approved !== true) return { ok: false, reason: 'plan not approved' };
  if (approval.covers === COVERS_BRIEFS) {
    const root = options.root || (options.file ? briefRoot(options.file) : null);
    if (!root) return { ok: false, reason: 'plan approval covers the briefs, but no repo root was given to check them' };
    if (approval.hash !== planHash(raw, { root })) {
      if (approval.fieldsHash === planHash(raw)) {
        const gone = missingBriefs(raw, root);
        return { ok: false, reason: gone.length ? `brief missing since approval: ${gone[0]}` : 'a brief changed since approval' };
      }
      return { ok: false, reason: 'plan changed since approval' };
    }
    return { ok: true, approval };
  }
  if (approval.hash !== planHash(raw)) return { ok: false, reason: 'plan changed since approval' };
  return { ok: true, approval, legacy: true };
}

// What a person reads before approving: one row per task, built only from the
// file, so the apply step can rebuild it and refuse a request whose summary
// does not match. Brief paths are absolute.
function planSummary(raw, file) {
  const root = briefRoot(file);
  const list = raw && Array.isArray(raw.tasks) ? raw.tasks : [];
  return list.filter((t) => t && typeof t === 'object' && !Array.isArray(t)).map((t) => {
    const owns = stringList(t.owns === undefined ? t.owners : t.owns, 40) || [];
    const dependsOn = stringList(t.depends_on === undefined ? t.dependsOn : t.depends_on, 20) || [];
    const brief = text(t.brief, 240);
    return {
      id: text(t.id, 80),
      title: text(t.title, 200),
      kind: text(t.kind, 40),
      placement: text(t.placement, 10) || text(t.host, 10),
      tool: text(t.tool, 40),
      model: text(t.model, 120),
      effort: text(t.effort, 12),
      fallbacks: stringList(t.fallbacks, 5) || [],
      skills: stringList(t.skills, 3) || [],
      // Runs in a shell on this host at `tasks verify`, so a person must see it.
      // Cut exactly as validate() cuts it, so this is the command that runs.
      verify: text(t.verify, 500),
      report: text(t.report, 240),
      owns,
      brief: brief ? briefPath(brief, root) : '',
      depends_on: dependsOn,
    };
  });
}

// A dashboard request names files for this host to read and write, and a token
// holder can file one. So it may only name a task list, and its briefs must sit
// inside that list's repo (symlinks resolved).
const TASK_LIST_NAME = /(^|[-.])tasks\.json$/;

function realOrSelf(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

function briefsOutside(raw, root) {
  const base = realOrSelf(path.resolve(root));
  const list = raw && Array.isArray(raw.tasks) ? raw.tasks : [];
  const out = [];
  for (const t of list) {
    const brief = t && typeof t === 'object' ? text(t.brief, 240) : '';
    if (!brief) continue;
    const full = path.resolve(root, brief);
    const real = fs.existsSync(full) ? realOrSelf(full) : path.join(realOrSelf(path.dirname(full)), path.basename(full));
    const rel = path.relative(base, real);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) out.push(brief);
  }
  return out;
}

// Is this plan request still the plan in the file? Returns { ok, reason, raw }.
function checkPlanRequest(context) {
  const ctx = context && typeof context === 'object' ? context : {};
  const file = typeof ctx.tasksFile === 'string' ? ctx.tasksFile : '';
  if (!file || !path.isAbsolute(file)) return { ok: false, reason: 'the request names no absolute tasks file' };
  if (!TASK_LIST_NAME.test(path.basename(realOrSelf(file)))) return { ok: false, reason: 'the request does not name a task list' };
  let raw;
  try {
    raw = load(file);
  } catch (e) {
    return { ok: false, reason: `tasks file unreadable: ${e.code === 'ENOENT' ? 'not found' : 'invalid'}` };
  }
  const checked = validate(raw, { index: null });
  if (checked.errors.length || !checked.tasks.length) return { ok: false, reason: 'the file is not a valid task list' };
  if ((ctx.plan || null) !== (checked.plan || null)) return { ok: false, reason: 'the request plan name does not match the file' };
  const root = briefRoot(file);
  if (briefsOutside(raw, root).length) return { ok: false, reason: 'a brief is outside the repo' };
  const gone = missingBriefs(raw, root);
  if (gone.length) return { ok: false, reason: `brief missing: ${gone[0]}` };
  if (planHash(raw, { root }) !== ctx.planHash) return { ok: false, reason: 'plan changed since the request' };
  if (JSON.stringify(canonical(planSummary(raw, file))) !== JSON.stringify(canonical(ctx.tasks))) {
    return { ok: false, reason: 'the request summary does not match the plan' };
  }
  return { ok: true, reason: null, raw };
}

// Called by src/approvals.js once a verified dashboard passkey session has
// approved a plan request. Writes the approval block only when the file still
// holds the requested plan; otherwise leaves it alone and says why.
function applyPlanApproval(context, { by, at, approvalId } = {}) {
  let check = checkPlanRequest(context);
  if (!check.ok) return { applied: false, reason: check.reason };
  // Checked again under the lock, against the content that gets written.
  state.updateTaskFile(context.tasksFile, (raw) => {
    check = checkPlanRequest(context);
    if (!check.ok) return false;
    raw.approval = {
      approved: true,
      by: text(by, 80) || 'dashboard',
      at: typeof at === 'string' && at ? at : new Date().toISOString(),
      hash: context.planHash,
      fieldsHash: planHash(raw),
      covers: COVERS_BRIEFS,
      via: 'dashboard',
      approvalId: text(approvalId, 80) || null,
    };
    return true;
  });
  return { applied: check.ok, reason: check.reason };
}

function registerOrchestratorOwner(owner, cwd, deps = {}) {
  const name = text(owner, 80);
  if (!name) return null;
  return registry.registerWorker({
    id: name,
    role: 'orchestrator',
    mode: 'orchestrator',
    state: 'working',
    cwd: path.resolve(cwd || process.cwd()),
  }, deps.registryOptions || {});
}

// The orchestrator already on the board for this project: a live
// orchestrator-role row whose cwd is the dispatch cwd. Its id is the owner name
// the CLI registered it under.
function findOrchestratorForCwd(cwd, deps = {}) {
  const target = path.resolve(cwd || process.cwd());
  try {
    for (const rec of registry.listWorkers(deps.registryOptions || {})) {
      if (!rec || rec.archived === true) continue;
      if (rec.role !== 'orchestrator' && rec.role !== 'head-honcho' && rec.mode !== 'orchestrator') continue;
      if (!rec.cwd || path.resolve(rec.cwd) !== target) continue;
      const name = text(rec.id, 80);
      if (name) return name;
    }
  } catch {
    // A registry read is best effort; the caller falls through to the thread id.
  }
  return null;
}

// A dispatch from inside a T3 thread carries that thread as its owner when
// nothing more specific is set, so `roostr wait --owner` and the board can scope
// it. `env` is injectable for tests.
function threadOwner(env = process.env) {
  const id = env && env.T3CODE_THREAD_ID ? text(env.T3CODE_THREAD_ID, 80) : null;
  return id ? `t3:${id}` : null;
}

// Worker names are an optional fun alias because workers are ephemeral. A draw
// that fails, returns nothing, or collides never blocks a dispatch.
function drawWorkerName(cfg, exclude = [], deps = {}) {
  const language = (cfg && cfg.headLanguage) || 'en';
  try {
    if (typeof deps.drawName === 'function') {
      const drawn = deps.drawName({ language, exclude });
      return text(drawn, 80) || null;
    }
    const names = require('./names');
    const drawn = names.drawFor({ language, count: 1, exclude, role: 'worker' });
    const first = Array.isArray(drawn) ? drawn[0] : drawn;
    return text(first, 80) || null;
  } catch {
    return null;
  }
}

// Every id and name already on the board, plus the orchestrator and the worker
// being dispatched, so a new alias never shadows a permanent identity.
function nameExcludes(owner, workerId, deps = {}) {
  const out = new Set([owner, workerId].filter(Boolean).map((v) => String(v).toLowerCase()));
  try {
    for (const rec of registry.listWorkers(deps.registryOptions || {})) {
      if (rec.id) out.add(String(rec.id).toLowerCase());
      if (rec.name) out.add(String(rec.name).toLowerCase());
      if (rec.role === 'orchestrator' || rec.role === 'head-honcho') {
        if (rec.owner) out.add(String(rec.owner).toLowerCase());
      }
    }
  } catch {
    // A registry read is best effort here; naming never fails a dispatch.
  }
  return [...out];
}

// The name an approval is recorded under when --by is not given: the person
// logged in at the terminal. Never a role name like the orchestrator's.
function osUserName(env = process.env) {
  let name = '';
  try {
    name = os.userInfo().username;
  } catch {
    name = '';
  }
  return text(name || env.USER || env.USERNAME || 'unknown', 80) || 'unknown';
}

function askLine(question, input, output) {
  const readline = require('node:readline');
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input, output });
    let answered = false;
    rl.on('close', () => { if (!answered) resolve(''); });
    rl.question(question, (answer) => {
      answered = true;
      rl.close();
      resolve(answer);
    });
  });
}

// Every spawn path marks its child with ROOSTR_WORKER=1 (src/runner.js). The
// human-only commands (approve, accept, reject, dispatch --force) refuse inside
// a marked process. A guardrail, not a sandbox: a worker running as the same
// user can unset the variable or edit the task file.
function isWorkerEnv(deps = {}) {
  const env = deps.env || process.env;
  return Boolean(env && env.ROOSTR_WORKER);
}

function refuseWorker(what, stderr) {
  stderr.write(`roostr ${what}: refused inside a worker (ROOSTR_WORKER is set); a person must run it\n`);
  return 4;
}

// Plan approval is a human act. It needs an interactive terminal (stdin and
// stdout both TTYs), shows the plan, and writes the approval only on `y`. There
// is no flag, code or environment variable that skips the question; tests
// inject the terminal and the answer through `deps`. This is a guardrail, not
// authentication: an agent that fakes a terminal still gets through.
async function approve(argv = [], deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const stdin = deps.stdin || process.stdin;
  const env = deps.env || process.env;
  const json = argv.includes('--json');
  const file = flagValue(argv, '--file') || deps.file || taskFile();
  const by = text(flagValue(argv, '--by'), 80) || osUserName(env);
  if (isWorkerEnv(deps)) {
    stderr.write('roostr tasks: a worker cannot approve a plan; a person must run `roostr tasks approve` in a terminal\n');
    return 4;
  }
  // Without a terminal (or with --request) nothing is approved here: one
  // big-decision request goes to the dashboard, where a passkey session decides.
  if (argv.includes('--request') || !(stdin && stdin.isTTY) || !(stdout && stdout.isTTY)) {
    return requestPlanApproval(argv, deps);
  }
  let raw;
  try {
    raw = load(file);
  } catch (e) {
    stderr.write(`roostr tasks: ${e.message}\n`);
    return 1;
  }
  // With --json, stdout carries only the approval record; the plan and the
  // question go to stderr. Validation problems are shown, not enforced here:
  // dispatch refuses an invalid list on its own.
  const talk = json ? stderr : stdout;
  const checked = validate(raw, deps.index === undefined ? {} : { index: deps.index });
  for (const e of checked.errors) talk.write(`warning: ${e}\n`);
  let table;
  try {
    table = formatTable(enrich(checked, { config: deps.config || null }));
  } catch {
    table = checked.tasks.map((t) => `${t.id}  ${t.kind}  ${t.status}  ${t.title}`).join('\n');
  }
  talk.write(`${checked.plan ? `plan: ${checked.plan}\n` : ''}${table}\n`);
  const root = briefRoot(file, deps.cwd);
  for (const b of missingBriefs(raw, root)) talk.write(`warning: brief not found: ${b}\n`);
  const shown = planHash(raw, { root });
  const ask = deps.ask || ((q) => askLine(q, stdin, talk));
  const answer = String((await ask('Approve this plan? [y/N] ')) || '').trim().toLowerCase();
  if (answer !== 'y' && answer !== 'yes') {
    stderr.write('roostr tasks: plan not approved\n');
    return 1;
  }
  // The prompt can wait for hours. Approve only what was shown, and write into
  // the file as it is now: saving the copy read before the question would undo
  // every edit made since.
  let hash = null;
  try {
    raw = state.updateTaskFile(file, (fresh) => {
      hash = planHash(fresh, { root });
      if (hash !== shown) return false;
      fresh.approval = { approved: true, by, at: new Date().toISOString(), hash, fieldsHash: planHash(fresh), covers: COVERS_BRIEFS };
      return true;
    });
  } catch (e) {
    stderr.write(`roostr tasks: could not update ${file}: ${e.message}\n`);
    return 1;
  }
  if (hash !== shown) {
    stderr.write('roostr tasks: the plan changed while it was waiting for your answer; nothing was approved. Run approve again to read the new plan\n');
    return 1;
  }
  const cwd = deps.cwd || process.cwd();
  const crewPath = flagValue(argv, '--crew') || deps.crewFile || crewfile.findCrewFile(cwd);
  const crew = crewPath ? crewfile.loadCrew(crewPath) : null;
  const owner = flagValue(argv, '--owner') || deps.owner || (crew && crew.orchestrator) || null;
  if (owner) registerOrchestratorOwner(owner, cwd, deps);
  if (argv.includes('--json')) stdout.write(`${JSON.stringify(raw.approval, null, 2)}\n`);
  else stdout.write(`approved ${path.basename(file)} by ${raw.approval.by} (${hash.slice(0, 12)})\n`);
  return 0;
}

// `roostr tasks approve` without a terminal, or with --request: file one
// big-decision approval carrying the plan, print how to wait for it, and exit
// 0 having approved nothing. The block is written later by src/approvals.js,
// only when a dashboard passkey session approves and the file still holds the
// same plan. A second request for the same file and hash returns the pending
// one. Never reached inside a worker (approve refuses first).
async function requestPlanApproval(argv = [], deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const json = argv.includes('--json');
  const file = path.resolve(flagValue(argv, '--file') || deps.file || taskFile());
  const approvals = deps.approvals || require('./approvals');
  const options = deps.approvalsOptions || {};
  let raw;
  try {
    raw = load(file);
  } catch (e) {
    stderr.write(`roostr tasks: ${e.message}\n`);
    return 1;
  }
  const checked = validate(raw, deps.index === undefined ? {} : { index: deps.index });
  if (checked.errors.length) {
    for (const e of checked.errors) stderr.write(`roostr tasks: ${e}\n`);
    stderr.write('roostr tasks: fix the plan before requesting approval\n');
    return 2;
  }
  if (!TASK_LIST_NAME.test(path.basename(file))) {
    stderr.write('roostr tasks: a dashboard request needs a task list named tasks.json or <name>-tasks.json\n');
    return 2;
  }
  const root = briefRoot(file, deps.cwd);
  const outside = briefsOutside(raw, root);
  if (outside.length) {
    stderr.write(`roostr tasks: brief is outside the repo: ${outside[0]}\n`);
    return 2;
  }
  const gone = missingBriefs(raw, root);
  if (gone.length) {
    for (const b of gone) stderr.write(`roostr tasks: brief not found: ${b}\n`);
    stderr.write('roostr tasks: every brief must exist before a plan can be approved\n');
    return 2;
  }
  const hash = planHash(raw, { root });
  const summary = planSummary(raw, file);
  const cwd = deps.cwd || process.cwd();
  const crewPath = flagValue(argv, '--crew') || deps.crewFile || crewfile.findCrewFile(cwd);
  const crew = crewPath ? crewfile.loadCrew(crewPath) : null;
  const owner = text(flagValue(argv, '--owner') || deps.owner || (crew && crew.orchestrator), 80) || null;
  const label = checked.plan || path.basename(file);
  let result;
  try {
    result = approvals.createPlanApproval({
      agentId: owner || 'roostr-tasks',
      owner: owner || 'orchestrator',
      host: 'ovh',
      action: `Approve plan: ${label} (${summary.length} task${summary.length === 1 ? '' : 's'})`,
      riskClass: 'big-decision',
      cwd,
      context: {
        kind: 'plan',
        tasksFile: file,
        planHash: hash,
        plan: checked.plan || null,
        tasks: summary,
        summary: `${summary.length} task${summary.length === 1 ? '' : 's'} in ${file}`,
      },
    }, options);
  } catch (e) {
    stderr.write(`roostr tasks: could not file the plan approval: ${e.message}\n`);
    return 1;
  }
  const item = result.approval;
  // A short-lived CLI waits for its own push (5 s at most) so exiting does not
  // cut it off. The outcome never changes the exit code.
  const sending = result.created && typeof approvals.notificationFor === 'function' ? approvals.notificationFor(item.id) : null;
  let notified = null;
  if (sending) notified = await sending;
  if (json) {
    stdout.write(`${JSON.stringify({
      requested: true, created: result.created, id: item.id, status: item.status, planHash: hash,
      tasksFile: file, expiresAt: item.expiresAt, notified: notified ? notified.ok === true : null,
    }, null, 2)}\n`);
  } else {
    stdout.write(`${result.created ? 'requested' : 'already pending:'} plan approval ${item.id} for ${path.basename(file)} (${hash.slice(0, 12)})\n`);
    stdout.write('nothing is approved yet; approve or deny it in the dashboard Approvals view (a passkey session is required)\n');
    stdout.write(`wait for it: roostr approval wait ${item.id}\n`);
    if (notified && notified.ok !== true) stderr.write(`roostr tasks: push notification not sent (${notified.error || 'failed'})\n`);
  }
  return 0;
}

// Can one name match both segment globs? `*` is any run of characters.
function segmentsMeet(a, b) {
  if (!a && !b) return true;
  if (a[0] === '*') return segmentsMeet(a.slice(1), b) || (b !== '' && segmentsMeet(a, b.slice(1)));
  if (b[0] === '*') return segmentsMeet(b, a);
  return a !== '' && b !== '' && a[0] === b[0] && segmentsMeet(a.slice(1), b.slice(1));
}

// Can one path match both segment lists? `**` is any number of segments.
function pathsMeet(a, b) {
  if (!a.length && !b.length) return true;
  if (a[0] === '**') return pathsMeet(a.slice(1), b) || (b.length > 0 && pathsMeet(a, b.slice(1)));
  if (b[0] === '**') return pathsMeet(b, a);
  return a.length > 0 && b.length > 0 && segmentsMeet(a[0], b[0]) && pathsMeet(a.slice(1), b.slice(1));
}

// A plain `owns` entry also covers everything below it, as in ownMatches().
function ownSegments(pattern) {
  const parts = pattern.split('/');
  return pattern.includes('*') ? parts : [...parts, '**'];
}

// Two unfinished tasks with no dependency path between them can run together,
// so a file both own is a merge conflict waiting to happen.
function overlapWarnings(tasks) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const reaches = (from, to) => {
    const seen = new Set();
    const queue = [from];
    while (queue.length) {
      const t = byId.get(queue.pop());
      for (const d of (t && t.depends_on) || []) {
        if (d === to) return true;
        if (!seen.has(d)) {
          seen.add(d);
          queue.push(d);
        }
      }
    }
    return false;
  };
  const open = tasks.filter((t) => t.status !== 'done');
  const out = [];
  for (const [i, a] of open.entries()) {
    for (const b of open.slice(i + 1)) {
      if (reaches(a.id, b.id) || reaches(b.id, a.id)) continue;
      const theirs = b.owns.map(normalizeOwn).filter(Boolean);
      const shared = a.owns.map(normalizeOwn).filter(Boolean)
        .filter((x) => theirs.some((y) => pathsMeet(ownSegments(x), ownSegments(y))));
      if (shared.length) {
        out.push(`tasks "${a.id}" and "${b.id}" have overlapping owns (${shared.slice(0, 3).join(', ')}) and no dependency between them`);
      }
    }
  }
  return out;
}

function validate(raw, options = {}) {
  const errors = [];
  const warnings = [];
  const tasks = [];
  const index = options.index === undefined ? skillsIndex.loadIndex() : options.index;
  const knownSkills = index ? new Set(index.skills.map((s) => s.name)) : null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { plan: null, tasks, errors: ['task list must be a JSON object'], warnings };
  }
  const version = raw.version === undefined ? raw.schema : raw.version;
  if (version !== undefined && version !== 1) errors.push('version must be 1');
  const plan = text(raw.plan, 240);
  if (!Array.isArray(raw.tasks)) errors.push('tasks must be an array');
  const seen = new Set();
  for (const [i, t] of (Array.isArray(raw.tasks) ? raw.tasks : []).entries()) {
    const at = `tasks[${i}]`;
    if (!t || typeof t !== 'object' || Array.isArray(t)) {
      errors.push(`${at} must be an object`);
      continue;
    }
    const id = text(t.id, 80);
    if (!id) errors.push(`${at}.id is required`);
    else if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(id)) errors.push(`${at}.id must be lowercase letters, numbers and hyphens`);
    else if (seen.has(id)) errors.push(`${at}.id "${id}" is duplicated`);
    else seen.add(id);
    const title = text(t.title, 200);
    if (!title) errors.push(`${at}.title is required`);
    const kind = text(t.kind, 40);
    if (!kind) errors.push(`${at}.kind is required`);
    else if (!config.TASK_KINDS.includes(kind)) errors.push(`${at}.kind must be one of ${config.TASK_KINDS.join(', ')}`);
    const brief = text(t.brief, 240);
    const report = text(t.report, 240);
    if (!brief) errors.push(`${at}.brief is required`);
    if (!report) errors.push(`${at}.report is required`);
    const status = text(t.status, 20) || 'pending';
    if (!STATUSES.includes(status)) errors.push(`${at}.status must be one of ${STATUSES.join(', ')}`);
    const placement = text(t.placement, 10) || text(t.host, 10) || 'ovh';
    if (!['ovh', 'mac'].includes(placement)) errors.push(`${at}.placement must be ovh or mac`);
    const tool = text(t.tool, 40);
    const effort = text(t.effort, 12);
    if (effort && !config.EFFORTS.includes(effort)) errors.push(`${at}.effort must be low, medium, high, xhigh or max`);
    const model = text(t.model, 120);
    // Refuse an effort the model cannot honour; warn (and later record null) when
    // the tool cannot pass one. An auto tool defaults to the dsh harness for
    // DeepSeek models; an explicit tool is respected.
    const evalTool = tool || capabilities.preferToolForModel('opencode', model);
    const effortDecision = capabilities.validateEffort(evalTool, model, effort);
    if (effortDecision.status === 'unsupported') errors.push(`${at}.${effortDecision.error}`);
    else if (effortDecision.warning) warnings.push(`${at}: ${effortDecision.warning}`);
    if (t.baseSha !== undefined && typeof t.baseSha !== 'string') errors.push(`${at}.baseSha must be a string`);
    const baseSha = text(t.baseSha, 80);
    if (t.verify !== undefined && typeof t.verify !== 'string') errors.push(`${at}.verify must be a string`);
    const verify = text(t.verify, 500);
    const fallbacks = stringList(t.fallbacks, 5);
    if (t.fallbacks !== undefined && fallbacks === null) errors.push(`${at}.fallbacks must be an array`);
    const ownsRaw = t.owns === undefined ? t.owners : t.owns;
    const owns = stringList(ownsRaw, 40);
    if (ownsRaw !== undefined && owns === null) errors.push(`${at}.owns must be an array`);
    const dependsRaw = t.depends_on === undefined ? t.dependsOn : t.depends_on;
    const dependsOn = stringList(dependsRaw, 20);
    if (dependsRaw !== undefined && dependsOn === null) errors.push(`${at}.depends_on must be an array`);
    const skillNames = stringList(t.skills, 3);
    if (t.skills !== undefined && skillNames === null) errors.push(`${at}.skills must be an array`);
    if (Array.isArray(t.skills)) {
      for (const [j, value] of t.skills.entries()) {
        if (typeof value !== 'string' || !value.trim()) errors.push(`${at}.skills[${j}] must be a non-empty string`);
      }
    }
    if (Array.isArray(t.skills) && t.skills.length > 3) errors.push(`${at}.skills accepts at most 3`);
    for (const name of skillNames || []) {
      if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(name)) {
        errors.push(`${at}.skills entry "${name}" must be lowercase letters, numbers and hyphens`);
      } else if (knownSkills && !knownSkills.has(name)) {
        errors.push(`${at}.skills names unknown skill "${name}" (run roostr skills index)`);
      }
    }
    if (id && title && kind && brief && report) {
      tasks.push({
        id, title, kind, brief, report, status, tool, effort, model,
        fallbacks: fallbacks || [], owns: owns || [], depends_on: dependsOn || [], skills: skillNames, placement,
        ...(baseSha ? { baseSha } : {}),
        ...(verify ? { verify } : {}),
      });
    }
  }
  for (const t of tasks) {
    for (const dep of t.depends_on) {
      if (!seen.has(dep)) errors.push(`task "${t.id}" depends on unknown task "${dep}"`);
    }
  }
  // Detect dependency cycles (P0-4)
  const deps = new Map();
  for (const t of tasks) deps.set(t.id, t.depends_on || []);
  const visiting = new Set();
  const visited = new Set();
  function hasCycle(id, stack) {
    if (visited.has(id)) return false;
    if (visiting.has(id)) return stack.includes(id);
    visiting.add(id);
    stack.push(id);
    for (const d of deps.get(id) || []) {
      if (hasCycle(d, stack)) return true;
    }
    stack.pop();
    visiting.delete(id);
    visited.add(id);
    return false;
  }
  // Find cycles
  const cycles = [];
  for (const id of deps.keys()) {
    if (hasCycle(id, [])) {
      // Find which nodes form cycle
      if (!cycles.includes(id)) cycles.push(id);
    }
  }
  if (cycles.length) {
    errors.push(`dependency cycle detected involving: ${cycles.slice(0,5).join(', ')}`);
  }
  warnings.push(...overlapWarnings(tasks));
  if (!tasks.length && !errors.length) errors.push('task list has no tasks');
  return { plan: plan || null, tasks, errors, warnings };
}

function applyOverrides(rec, task, cfg) {
  const out = { ...rec };
  if (task.tool) {
    out.recommendedTool = task.tool;
    out.toolSource = 'task-file';
  }
  if (task.effort && config.EFFORTS.includes(task.effort)) {
    out.recommendedEffort = task.effort;
    out.recommendedTier = config.TIER_BY_EFFORT[task.effort];
    out.source = 'task-file';
  }
  if (task.model) {
    out.preferredModel = task.model;
    out.modelSource = 'task-file';
    if (cfg.disabledModels.includes(task.model)) {
      out.recommendedModel = null;
      out.modelWarning = 'configure an available model';
      out.requiresModelChoice = true;
    } else {
      out.recommendedModel = task.model;
      out.requiresModelChoice = false;
      out.modelWarning = null;
    }
  }
  if (task.fallbacks && task.fallbacks.length) {
    out.fallbacks = task.fallbacks.slice(0, 5);
    out.availableFallbacks = out.fallbacks.filter((m) => !cfg.disabledModels.includes(m));
  }
  return out;
}

// Skills attached to a task, in the order the dispatch prompt will list them.
// Explicit names win; an empty list falls through to automatic picks only when
// config.skills.auto is on. A missing index is an empty list, never an error.
function resolveSkills(task, cfg, index, dir) {
  if (!cfg || !cfg.skills || cfg.skills.enabled === false) return [];
  if (String(process.env.ROOSTR_SKILLS || '').trim().toLowerCase() === 'off') return [];
  const idx = index === undefined ? skillsIndex.loadIndex() : index;
  if (!idx || !Array.isArray(idx.skills)) return [];
  const explicit = Array.isArray(task.skills) ? task.skills.slice(0, 3) : [];
  if (explicit.length) {
    const picks = [];
    for (const name of explicit) {
      const skill = idx.skills.find((s) => s.name === name);
      if (!skill) continue;
      picks.push({ name: skill.name, hash: skill.hash, bytes: skill.bytes, path: skillsIndex.skillFile(skill) });
    }
    return picks;
  }
  if (!cfg.skills.auto) return [];
  return skillsRecommend
    .recommend(`${task.title || ''} ${task.brief || ''}`, task.kind, { index: idx, config: cfg, maxPerTask: cfg.skills.maxPerTask, owns: task.owns, cwd: dir })
    .map((p) => ({ name: p.name, hash: p.hash, bytes: p.bytes, path: p.path }));
}

// Asked of every worker while memory is on: a done task retains only what its
// report puts under this heading.
const MEMORY_HINT = 'If you learned something a future task in this repo must know (a decision, a convention, a trap), add a "## Memory" section to your report with at most 3 bullets. Leave it out otherwise.';

// The worker prompt: the brief pointer block, an optional rejection note from
// the previous attempt, one skills pointer line per attached skill, the repo
// wiki pointer when the worktree has one, and the precomputed `Relevant memory:`
// block from dispatch. Bodies stay out; the worker reads them itself.
// `options.mapPath` rewrites every path for a mac worker so no local checkout
// path crosses the link; it defaults to identity, so an OVH prompt is
// byte-for-byte unchanged when no rejection note, wiki or memory applies.
function buildTaskPrompt(task, worktree, skills = [], options = {}) {
  const mapPath = typeof options.mapPath === 'function' ? options.mapPath : (p) => p;
  const where = mapPath(worktree);
  const base = task.brief
    ? `${task.title}\n\nYou are in ${where}. Read and follow ${mapPath(task.brief)}. Write the report to ${mapPath(task.report)}. Use absolute paths under ${where} and do not cd to the main repo. Run the package tests and ./verify.sh before reporting.`
    : task.title;
  const rejectionNote = cleanRejectionNote(
    options.rejectionNote !== undefined ? options.rejectionNote : (task && task.rejectionNote),
  );
  const lines = (skills || []).filter((s) => s && s.path && typeof s.inline !== 'string').map((s) => `Skills: read ${mapPath(s.path)} for ${s.name}`);
  const inlined = (skills || []).filter((s) => s && typeof s.inline === 'string');
  try {
    const wikiIndex = path.join(worktree, 'docs', 'wiki', 'index.md');
    if (fs.existsSync(wikiIndex)) lines.push(`Repo wiki: ${mapPath(wikiIndex)}`);
  } catch {
    // A missing worktree just skips the pointer.
  }
  if (options.memoryHint && task.report) lines.push(MEMORY_HINT);
  const sections = [base];
  if (rejectionNote) sections.push(`Previous attempt rejected:\n${rejectionNote}`);
  if (lines.length) sections.push(lines.join('\n'));
  for (const s of inlined) sections.push(`Skill ${s.name} (full text):\n\n${s.inline.trim()}`);
  const memoryBlock = typeof options.memory === 'string' ? options.memory.trim() : '';
  if (memoryBlock) sections.push(memoryBlock);
  return sections.join('\n\n');
}

// The first non-empty line of a task's brief, without heading marks.
function briefLine(task, root) {
  if (!root || !task || !task.brief) return '';
  try {
    const body = fs.readFileSync(path.resolve(root, task.brief), 'utf8');
    const line = body.split('\n').map((l) => l.replace(/^[#\s]+/, '').replace(/\s+/g, ' ').trim()).find(Boolean);
    return line || '';
  } catch {
    return '';
  }
}

// The recall query for one task: its title and the first line of its brief,
// which is what a meaning search can match decisions and conventions against.
function recallQueryFor(task, root) {
  return [(task && task.title) || '', briefLine(task, root)].join(' ').trim().slice(0, 300);
}

// Recall is fail-soft: it returns a block, or nothing plus an `error` the
// caller turns into a ledger note. It never throws into a dispatch.
async function recallForPrompt(task, opts = {}) {
  const mem = opts.memory || memory;
  try {
    const res = await mem.recall(recallQueryFor(task, opts.cwd), {
      bank: opts.bank,
      cwd: opts.cwd,
      config: opts.config,
      env: opts.env,
      fetch: opts.fetch,
      spoolFile: opts.spoolFile,
      now: opts.now,
    });
    if (res && res.block) return { block: res.block, error: null };
    return { block: null, error: (res && res.error) || null };
  } catch (e) {
    return { block: null, error: e && e.message ? e.message : String(e) };
  }
}

// The report body. The worker writes it in its worktree, which is the only
// copy until the branch merges, so that one is read first.
function reportBody(root, task, worktree) {
  const t = task || {};
  if (!t.report) return '';
  const dirs = [worktree, storedWorktree(t.worktree, root), t.id ? path.join(root, '.worktrees', t.id) : null, root];
  for (const dir of dirs) {
    if (!dir) continue;
    try {
      return fs.readFileSync(path.resolve(root, dir, t.report), 'utf8');
    } catch {
      // Not here; try the next copy.
    }
  }
  return '';
}

// First lines of a report, flattened, for the retain summary.
function reportExcerpt(body, max = 240) {
  return String(body || '')
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 6)
    .join(' ')
    .slice(0, max);
}

// The bullets under a report's "## Memory" heading, at most 3. Headings and
// bullets inside a code fence are examples, not memory.
function memoryBullets(body, max = 3) {
  const bullets = [];
  let fence = null;
  let inside = false;
  let open = false;
  for (const line of String(body || '').split('\n')) {
    const mark = /^\s*(`{3,}|~{3,})/.exec(line);
    if (mark) {
      if (!fence) fence = mark[1];
      else if (mark[1][0] === fence[0] && mark[1].length >= fence.length) fence = null;
      open = false;
      continue;
    }
    if (fence) continue;
    const heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) {
      inside = heading[1] === '##' && heading[2].toLowerCase() === 'memory';
      open = false;
      continue;
    }
    if (!inside) continue;
    const bullet = /^\s{0,3}(?:[-*+]|\d+[.)])\s+(.*\S)/.exec(line);
    if (bullet) {
      if (bullets.length >= max) break;
      bullets.push(bullet[1].replace(/\s+/g, ' ').trim());
      open = true;
    } else if (open && /^\s+\S/.test(line)) {
      bullets[bullets.length - 1] += ` ${line.replace(/\s+/g, ' ').trim()}`;
    } else {
      open = false;
    }
  }
  return bullets;
}

// What one outcome is worth remembering, at most 600 chars, or null. A done
// task keeps only what its report marked; a block is always a lesson.
function taskMemorySummary(task, status, root, options = {}) {
  const t = task || {};
  const prefix = `${t.id || 'task'} (${t.kind || '?'}):`;
  const body = reportBody(root, t, options.worktree);
  if (status === 'done') {
    const bullets = memoryBullets(body);
    return bullets.length ? `${prefix} ${bullets.join('; ')}`.slice(0, 600) : null;
  }
  const reason = String(options.reason || 'gate failed').replace(/\s+/g, ' ').trim().slice(0, 240);
  const excerpt = reportExcerpt(body, 240);
  return `${prefix} blocked: ${reason}${excerpt ? `. Report: ${excerpt}` : ''}`.slice(0, 600);
}

function taskMemoryTags(task, status, root, settings) {
  const t = task || {};
  return [
    `project:${memory.repoName(root)}`,
    'agent:roostr',
    'source:roostr-dispatch',
    `task:${t.id || 'task'}`,
    `kind:${t.kind || 'unknown'}`,
    `outcome:${status}`,
    t.model ? `model:${t.model}` : null,
    settings && settings.hostTag ? `host:${os.hostname()}` : null,
  ].filter(Boolean).slice(0, 10);
}

function memorySettings(deps = {}) {
  try {
    return memory.settings({ config: deps.config, env: deps.env });
  } catch {
    return { enabled: false, bank: '', bankPrefix: memory.DEFAULTS.bankPrefix, hostTag: false };
  }
}

// The bank for a repo: an explicit `memory.bank` wins unchanged, else the
// configured prefix plus the repo name.
function memoryBankFor(mem, root, settings) {
  if (settings.bank) return settings.bank;
  const name = mem && typeof mem.repoBank === 'function' ? mem.repoBank : memory.repoBank;
  return name(root, settings.bankPrefix);
}

// One note per process for each bank a retain had to drop.
const notedMissingBanks = new Set();

function noteMissingBank(res, task, deps) {
  if (!res || !res.missingBank || notedMissingBanks.has(res.missingBank)) return;
  notedMissingBanks.add(res.missingBank);
  const append = deps.ledgerAppend || ((entry) => ledger.append(entry, deps.ledgerFile));
  try {
    append({
      at: new Date().toISOString(),
      event: 'memory_retain',
      task: (task && task.id) || null,
      bank: res.missingBank,
      result: 'skip',
      reason: `bank ${res.missingBank} does not exist; create it with PUT /v1/default/banks/${encodeURIComponent(res.missingBank)}`,
    });
  } catch {
    // A ledger hiccup never fails the caller.
  }
}

// Fire-and-forget retain of one task outcome. Only done or blocked is
// retained; any other status is a no-op. The promise never rejects.
function retainTaskOutcome(task, status, deps = {}) {
  const skipped = Promise.resolve({ ok: false, skipped: true });
  if (status !== 'done' && status !== 'blocked') return skipped;
  try {
    const mem = deps.memory || memory;
    const root = deps.repoRoot || taskRepoRoot(deps.file, deps.cwd);
    const settings = memorySettings(deps);
    const summary = taskMemorySummary(task, status, root, { reason: deps.reason, worktree: deps.worktree });
    if (!summary) return skipped;
    const pending = mem.retain(summary, {
      bank: deps.bank || memoryBankFor(mem, root, settings),
      tags: taskMemoryTags(task, status, root, settings),
      cwd: root,
      config: deps.config,
      env: deps.env,
      fetch: deps.fetch,
      spoolFile: deps.spoolFile,
      now: deps.now,
    });
    return Promise.resolve(pending)
      .then((res) => { noteMissingBank(res, task, deps); return res; })
      .catch(() => ({ ok: false }));
  } catch {
    return Promise.resolve({ ok: false });
  }
}

function enrich(list, { config: cfg = null, crew = null } = {}) {
  const c = cfg || config.loadConfig().config;
  return list.tasks.map((task) => ({
    ...task,
    recommendation: applyOverrides(advisor.recommend(task.title, null, task.model || null, { kind: task.kind, crew, config: c }), task, c),
  }));
}

function formatTable(rows) {
  const lines = ['id                kind      effort  tier       model                    conf    status'];
  for (const r of rows) {
    const rec = r.recommendation;
    const model = rec.recommendedModel || (rec.requiresModelChoice ? '<choose>' : '?');
    lines.push([
      r.id.padEnd(17),
      r.kind.padEnd(9),
      rec.recommendedEffort.padEnd(7),
      rec.recommendedTier.padEnd(10),
      model.padEnd(24),
      rec.confidence.padEnd(7),
      r.status,
    ].join(' '));
    if (rec.fallbacks.length) lines.push(`  fallbacks: ${rec.fallbacks.join(', ')}`);
    if (rec.requiresModelChoice) lines.push('  choice: preferred model is disabled, pick one fallback');
  }
  return lines.join('\n');
}

function flagValue(args, name) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
}

// The task id: the first argument that is neither a flag nor a flag's value.
const VALUE_FLAGS = new Set(['--file', '--root', '--cwd', '--rework', '--cost', '--note']);

function positional(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (VALUE_FLAGS.has(argv[i])) i += 1;
    else if (!argv[i].startsWith('-')) return argv[i];
  }
  return null;
}

// -----------------------------------------------------------------------------
// Self-driving dispatch and the `owns` gate
// -----------------------------------------------------------------------------

// Run a program with an argv array (never a shell) and resolve with a small
// result object so callers do not have to branch on an Error.
function execFileP(file, args, options = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { maxBuffer: 8 * 1024 * 1024, ...options }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: stdout || '',
        stderr: stderr || '',
        error: err || null,
      });
    });
  });
}

function splitLines(text) {
  return String(text || '').split('\n').map((s) => s.trim()).filter(Boolean);
}

function normalizeOwn(p) {
  const s = String(p || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!s || s.startsWith('/') || /(^|\/)\.\.(\/|$)/.test(s)) return '';
  return s;
}

function globToRegex(pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  const withTokens = escaped
    .replace(/\*\*\//g, '\0GLOBSTAR_SLASH\0')
    .replace(/\/\*\*/g, '\0SLASH_GLOBSTAR\0')
    .replace(/\*\*/g, '\0GLOBSTAR\0')
    .replace(/\*/g, '[^/]*')
    .replace(/\0GLOBSTAR_SLASH\0/g, '(?:[^/]+/)*')
    .replace(/\0SLASH_GLOBSTAR\0/g, '/.*')
    .replace(/\0GLOBSTAR\0/g, '.*');
  return new RegExp(`^${withTokens}$`);
}

function ownMatches(rel, pattern) {
  if (!pattern) return false;
  if (pattern.includes('*')) return globToRegex(pattern).test(rel);
  return rel === pattern || rel.startsWith(`${pattern}/`);
}

// The owns gate: every changed path must be one the task declared it owns.
// Supports exact paths, directory prefixes, and simple globs (* and **).
// A task that edits anything else is blocked before it can be marked done.
function checkOwns(changed = [], owns = []) {
  const patterns = (owns || []).map(normalizeOwn).filter(Boolean);
  const offenders = [];
  for (const f of changed) {
    const raw = String(f || '').trim();
    if (!raw) continue;
    const rel = normalizeOwn(raw);
    if (!rel || !patterns.some((p) => ownMatches(rel, p))) offenders.push(rel || raw);
  }
  return { ok: offenders.length === 0, offenders };
}

// Vendored dependency trees and symlinked artifacts are environment noise, but
// only while untracked: anything committed or tracked is a worker edit and
// always meets the owns gate.
function isVendoredArtifact(rel) {
  return /(^|\/)node_modules(\/|$)/.test(String(rel));
}

function isSymlink(rel, cwd) {
  try {
    return fs.lstatSync(path.join(cwd, rel)).isSymbolicLink();
  } catch {
    return false;
  }
}

// Every path this worktree touched: committed changes since baseSha (or merge-base
// against main/master) unioned with uncommitted changes against HEAD and
// untracked files. `git diff --name-only` alone misses new or committed files.
async function changedFiles(cmd, cwd, baseSha = null) {
  const out = new Set();
  let usedBase = false;
  const base = typeof baseSha === 'string' ? baseSha.trim() : '';
  if (base) {
    const baseDiff = await cmd('git', ['diff', '--name-only', `${base}..HEAD`], { cwd });
    if (baseDiff.code === 0) {
      for (const f of splitLines(baseDiff.stdout)) out.add(f);
      usedBase = true;
    }
  }
  if (!usedBase) {
    const sym = await cmd('git', ['symbolic-ref', '--quiet', 'HEAD'], { cwd });
    if (sym.code === 0 && sym.stdout.trim()) {
      const headRev = await cmd('git', ['rev-parse', 'HEAD'], { cwd });
      const headSha = headRev.code === 0 ? headRev.stdout.trim() : '';
      for (const branch of ['main', 'master']) {
        const mb = await cmd('git', ['merge-base', branch, 'HEAD'], { cwd });
        const mbSha = mb.code === 0 ? mb.stdout.trim() : '';
        if (mbSha) {
          if (!headSha || mbSha !== headSha) {
            const mbDiff = await cmd('git', ['diff', '--name-only', `${mbSha}..HEAD`], { cwd });
            if (mbDiff.code === 0) {
              for (const f of splitLines(mbDiff.stdout)) out.add(f);
            }
          }
          break;
        }
      }
    }
  }
  const head = await cmd('git', ['diff', '--name-only', 'HEAD'], { cwd });
  if (head.code === 0) {
    for (const f of splitLines(head.stdout)) out.add(f);
  } else {
    const plain = await cmd('git', ['diff', '--name-only'], { cwd });
    if (plain.code === 0) for (const f of splitLines(plain.stdout)) out.add(f);
  }
  // Untracked links and vendored trees stay out of the owns list. Any untracked
  // path other than the configured [worktree].symlink links still makes the
  // tree dirty, and verify refuses a dirty tree.
  const untracked = await cmd('git', ['ls-files', '--others', '--exclude-standard'], { cwd });
  if (untracked.code === 0) {
    for (const f of splitLines(untracked.stdout)) {
      if (out.has(f) || isVendoredArtifact(f) || isSymlink(f, cwd)) continue;
      out.add(f);
    }
  }
  return [...out].sort();
}

// -----------------------------------------------------------------------------
// Post-merge wiki keeper
// -----------------------------------------------------------------------------

// Queue one kind=docs, effort=low keeper after a task batch merges. The keeper
// updates docs/wiki/ from the merged diff; the model is never hard-coded, it
// comes from the same kind=docs recommendation dispatch uses. Callers own the
// tasks-file write, so this only mutates `raw` and writes the brief file.
const KEEPER_TITLE = 'Wiki keeper: reconcile the wiki with a merged batch';
const KEEPER_OWNER = 'docs/wiki/';

function resolveKeeperNow(deps = {}) {
  if (deps.now instanceof Date) return deps.now;
  if (typeof deps.now === 'function') {
    const v = deps.now();
    return v instanceof Date ? v : new Date(v);
  }
  if (typeof deps.at === 'string' && deps.at) {
    const d = new Date(deps.at);
    if (!Number.isNaN(d.getTime())) return d;
  }
  return new Date();
}

function repoRootFor(file) {
  // tasks.json is <repo>/docs/orchestration/tasks.json.
  return path.resolve(path.dirname(file), '..', '..');
}

// The repo directory for memory banking. `repoRootFor` assumes the canonical
// tasks path; when the file lives elsewhere (an explicit --file), the directory
// holding it is the best repo root available.
function taskRepoRoot(file, fallback) {
  try {
    const root = repoRootFor(file);
    if (fs.existsSync(path.join(root, 'docs', 'orchestration'))) return root;
  } catch {
    // Fall through to the file's own directory.
  }
  return (file && path.dirname(file)) || fallback || process.cwd();
}

// The nearest directory at or above `dir` that holds `.git`, or null.
function checkoutRoot(dir) {
  let at = path.resolve(dir);
  for (;;) {
    if (fs.existsSync(path.join(at, '.git'))) return at;
    const up = path.dirname(at);
    if (up === at) return null;
    at = up;
  }
}

// The main checkout of the repo holding `dir`, also when `dir` is inside a
// linked worktree. Stored worktree paths are relative to it.
function mainRepoRoot(dir) {
  const at = checkoutRoot(dir);
  if (!at) return path.resolve(dir);
  try {
    const link = /^gitdir: (.+)$/m.exec(fs.readFileSync(path.join(at, '.git'), 'utf8'));
    const gitdir = link ? path.resolve(at, link[1].trim()) : '';
    const holder = path.dirname(gitdir);
    if (path.basename(holder) === 'worktrees' && path.basename(path.dirname(holder)) === '.git') {
      return path.dirname(path.dirname(holder));
    }
  } catch {
    // `.git` is a directory: this is the main checkout.
  }
  return at;
}

// The tasks file is tracked, so it never records a machine path.
function portableWorktree(worktree, cwd) {
  const rel = path.relative(realOrSelf(mainRepoRoot(cwd)), realOrSelf(path.resolve(cwd, worktree)));
  return rel.split(path.sep).join('/') || '.';
}

// Reads both the relative form and the absolute values older files hold.
function storedWorktree(value, base) {
  const recorded = typeof value === 'string' ? value.trim() : '';
  if (!recorded) return null;
  return path.isAbsolute(recorded) ? recorded : path.resolve(mainRepoRoot(base), recorded);
}

// The checkout holding a tasks file, or null when it is in none. A command given
// --file acts on that repository, wherever it was typed.
function fileCheckout(file) {
  return checkoutRoot(path.dirname(realOrSelf(path.resolve(file))));
}

// The git common dir, shared by a repository's main and linked worktrees.
async function gitCommonDir(dir, cmd = execFileP) {
  const run = await cmd('git', ['rev-parse', '--git-common-dir'], { cwd: dir });
  const out = run.code === 0 ? String(run.stdout || '').trim() : '';
  return out ? realOrSelf(path.resolve(dir, out)) : null;
}

// True when `repo` is a git repository and `dir` is not part of it.
async function outsideRepo(repo, dir) {
  const own = repo ? await gitCommonDir(repo) : null;
  return Boolean(own) && (await gitCommonDir(dir)) !== own;
}

function keeperRows(tasks) {
  return (Array.isArray(tasks) ? tasks : []).filter((t) => t && Array.isArray(t.keeperFor));
}

function countKeepersForDate(tasks, date) {
  return keeperRows(tasks).filter((t) => typeof t.queuedAt === 'string' && t.queuedAt.slice(0, 10) === date).length;
}

// A keeper already covers this exact merged set: never queue a second one.
function keeperAlreadyQueued(raw, ids) {
  const want = [...ids].sort().join(',');
  return keeperRows(raw && raw.tasks).some((t) => [...t.keeperFor].sort().join(',') === want);
}

function keeperCountToday(raw, file, date) {
  let count = countKeepersForDate(raw && raw.tasks, date);
  try {
    const archiveFile = path.join(path.dirname(file), 'archive', `${date}.json`);
    if (fs.existsSync(archiveFile)) {
      const doc = JSON.parse(fs.readFileSync(archiveFile, 'utf8'));
      count += countKeepersForDate(doc && doc.tasks, date);
    }
  } catch {
    // An unreadable archive only means the cap counts fewer rows.
  }
  return count;
}

// Union of the paths each merged task touched, using the same merge-base logic
// the owns gate uses. A task with no recorded worktree contributes nothing.
async function collectKeeperTouched(merged, deps = {}) {
  const cmd = deps.execFile || deps.cmd || execFileP;
  const out = new Set();
  for (const task of merged || []) {
    const base = deps.file ? taskRepoRoot(path.resolve(deps.file)) : process.cwd();
    const worktree = storedWorktree(text(task && task.worktree, 400), base);
    if (!worktree) continue;
    const baseSha = text(task && task.baseSha, 80) || null;
    try {
      const files = await changedFiles(cmd, worktree, baseSha);
      for (const f of files) out.add(f);
    } catch {
      // A removed worktree means no touched paths for that task.
    }
  }
  return [...out].sort();
}

function keeperRepoRoot(deps = {}) {
  if (deps.repoRoot) return deps.repoRoot;
  if (deps.file) {
    const resolved = path.resolve(deps.file);
    return fileCheckout(resolved) || taskRepoRoot(resolved);
  }
  return process.cwd();
}

function hasRepoWiki(root) {
  if (!root || typeof root !== 'string') return false;
  try {
    return fs.statSync(path.join(root, 'docs', 'wiki', 'index.md')).isFile();
  } catch {
    return false;
  }
}

// Returns { queued, reason, id, task, merged, touched }. Never throws on a
// policy skip, so a keeper decision cannot fail an accept or an archive.
async function queueWikiKeeper(raw, deps = {}) {
  const now = resolveKeeperNow(deps);
  const at = now.toISOString();
  const date = at.slice(0, 10);
  const cfg = deps.config || config.loadConfig().config;
  const keeperCfg = (cfg && cfg.wiki && cfg.wiki.keeper) || { enabled: true, maxPerDay: 6 };
  const ledgerAppend = deps.ledgerAppend || ((entry) => ledger.append(entry, deps.ledgerFile));
  const result = { queued: false, reason: null, id: null, task: null, merged: [], touched: [] };

  if (keeperCfg.enabled === false) {
    result.reason = 'disabled';
    return result;
  }

  const root = keeperRepoRoot(deps);
  if (!hasRepoWiki(root)) {
    result.reason = 'no wiki';
    return result;
  }

  const merged = Array.isArray(deps.merged)
    ? deps.merged.filter((t) => t && t.id)
    : (Array.isArray(raw && raw.tasks)
      // A keeper row is never merged work of its own: its only output is
      // docs/wiki/ and its report, so counting it would queue a keeper for the
      // keeper, forever.
      ? raw.tasks.filter((t) => t && t.status === 'done' && !t.keeperId && !Array.isArray(t.keeperFor))
      : []);
  const ids = [...new Set(merged.map((t) => text(t.id, 80)).filter(Boolean))];
  result.merged = ids;
  if (!ids.length) {
    result.reason = 'no merged tasks';
    return result;
  }
  if (keeperAlreadyQueued(raw, ids)) {
    result.reason = 'already queued';
    return result;
  }

  const touched = Array.isArray(deps.touched)
    ? deps.touched.map((p) => String(p || '').trim()).filter(Boolean)
    : await collectKeeperTouched(merged, deps);
  result.touched = touched;

  if (!wiki.keeperNeeded(touched)) {
    result.reason = 'no in-scope changes';
    return result;
  }

  const cap = Number.isInteger(Number(keeperCfg.maxPerDay)) ? Number(keeperCfg.maxPerDay) : 6;
  const queuedToday = keeperCountToday(raw, deps.file, date);
  if (queuedToday >= cap) {
    result.reason = 'daily cap reached';
    result.cap = cap;
    try {
      ledgerAppend({
        at, event: 'warning', kind: 'wiki-keeper', stage: 'queue',
        result: 'skipped', reason: 'daily cap reached', cap, queuedToday, taskCount: ids.length,
      });
    } catch {
      // A ledger hiccup never blocks the caller.
    }
    return result;
  }

  const id = wiki.keeperTaskId(date, queuedToday + 1);
  const briefRel = path.posix.join('docs', 'orchestration', 'tasks', `${id}.md`);
  const reportRel = path.posix.join('docs', 'orchestration', 'reports', `${id}.md`);
  const reports = {};
  for (const task of merged) {
    const rid = text(task && task.report, 240);
    if (rid) reports[text(task.id, 80)] = rid;
  }

  // Model choice stays on the recommend path for kind docs.
  let model = null;
  try {
    const recommend = typeof deps.recommend === 'function' ? deps.recommend : advisor.recommend;
    const rec = recommend(`${KEEPER_TITLE} for ${ids.join(', ')}`, null, null, { kind: wiki.KEEPER_KIND, config: cfg });
    const candidate = rec && text(rec.recommendedModel, 120);
    if (candidate) {
      const evalTool = capabilities.preferToolForModel('opencode', candidate);
      const decision = capabilities.validateEffort(evalTool, candidate, wiki.KEEPER_EFFORT);
      if (decision.status !== 'unsupported' && decision.status !== 'invalid') model = candidate;
    }
  } catch {
    // No recommendation is fine: dispatch routes the task again at spawn time.
  }

  const row = {
    id,
    title: KEEPER_TITLE,
    kind: wiki.KEEPER_KIND,
    status: 'pending',
    effort: wiki.KEEPER_EFFORT,
    brief: briefRel,
    report: reportRel,
    owns: [KEEPER_OWNER, reportRel],
    depends_on: [],
    keeperFor: ids,
    queuedAt: at,
  };
  if (model) row.model = model;

  try {
    const briefFile = path.join(root, briefRel);
    fs.mkdirSync(path.dirname(briefFile), { recursive: true });
    fs.writeFileSync(briefFile, wiki.keeperBrief({ id, ids, reports, touched, date }), 'utf8');
  } catch (e) {
    result.reason = `could not write brief: ${e.message}`;
    return result;
  }

  if (!Array.isArray(raw.tasks)) raw.tasks = [];
  raw.tasks.push(row);
  for (const task of merged) {
    if (task && typeof task === 'object') task.keeperId = id;
  }

  try {
    ledgerAppend({
      at, event: 'wiki_keeper', stage: 'queue', result: 'queued',
      task: id, kind: wiki.KEEPER_KIND, effort: wiki.KEEPER_EFFORT, model,
      merged: ids, touched, brief: briefRel, report: reportRel,
    });
  } catch {
    // A ledger hiccup never blocks the queue.
  }

  result.queued = true;
  result.id = id;
  result.task = row;
  return result;
}

// Put a queued keeper onto the file as it is now. The keeper is built from an
// earlier read, so another writer may have queued the same one meanwhile.
function addKeeper(fresh, { task, merged }) {
  if (!Array.isArray(fresh.tasks)) fresh.tasks = [];
  if (keeperAlreadyQueued(fresh, merged) || fresh.tasks.some((t) => t && t.id === task.id)) return false;
  fresh.tasks.push(task);
  for (const t of fresh.tasks) {
    if (t && merged.includes(t.id)) t.keeperId = task.id;
  }
  return true;
}

function readWorktreeSymlinks(repoRoot) {
  for (const name of ['.roostr.toml', '.crew-board.toml']) {
    const p = path.join(repoRoot, name);
    if (!fs.existsSync(p)) continue;
    try {
      const data = crewfile.parseToml(fs.readFileSync(p, 'utf8'));
      const wt = data && data.worktree;
      if (!wt || typeof wt !== 'object' || Array.isArray(wt)) return [];
      if (!Array.isArray(wt.symlink)) return [];
      return wt.symlink.filter((s) => typeof s === 'string').map((s) => s.trim()).filter(Boolean);
    } catch {
      return [];
    }
  }
  return [];
}

function pathExists(p) {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

function symlinkWorktreeAssets(repoRoot, worktreeDir, symlinks) {
  for (const rawRel of symlinks || []) {
    if (typeof rawRel !== 'string') continue;
    const trimmed = rawRel.trim();
    if (!trimmed || path.isAbsolute(trimmed)) continue;
    const rel = trimmed.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) continue;
    const srcPath = path.join(repoRoot, rel);
    const dstPath = path.join(worktreeDir, rel);
    if (!fs.existsSync(srcPath) || pathExists(dstPath)) continue;
    try {
      fs.mkdirSync(path.dirname(dstPath), { recursive: true });
      fs.symlinkSync(srcPath, dstPath);
    } catch {
      // Never fail dispatch if a symlink cannot be created.
    }
  }
}

// What `git status` reports in a worktree, leaving out the untracked links
// dispatch itself made from [worktree].symlink.
async function dirtyPaths(cmd, dir, symlinks = []) {
  const run = await cmd('git', ['status', '--porcelain', '-z', '--untracked-files=all'], { cwd: dir });
  if (run.code !== 0) throw new Error(`git status failed in ${dir}: ${(run.stderr || '').trim()}`);
  const links = new Set(symlinks.map(normalizeOwn).filter(Boolean));
  return String(run.stdout || '').split('\0').filter(Boolean)
    .filter((entry) => !(entry.startsWith('?? ') && links.has(entry.slice(3)) && isSymlink(entry.slice(3), dir)))
    .map((entry) => entry.replace(/^[ MADRCUT?!]{2} /, ''));
}

// Why `dir` cannot be used as the clean worktree of `branch`, or null.
async function worktreeProblem(cmd, dir, branch, symlinks) {
  const top = await cmd('git', ['rev-parse', '--show-toplevel'], { cwd: dir });
  if (top.code !== 0 || realOrSelf(top.stdout.trim()) !== realOrSelf(path.resolve(dir))) {
    return `${dir} exists but is not a git worktree`;
  }
  const head = await cmd('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: dir });
  if (head.code !== 0 || head.stdout.trim() !== branch) return `worktree ${dir} is not on branch ${branch}`;
  const dirty = await dirtyPaths(cmd, dir, symlinks);
  if (dirty.length) {
    return `worktree ${dir} is dirty (${dirty.slice(0, 5).join(', ')}); commit or move those changes first`;
  }
  return null;
}

// Cut the task's worktree, or take up what an earlier run left behind.
// Nothing is ever deleted or forced to make room.
async function prepareWorktree(cmd, { cwd, worktree, branch, symlinks }) {
  const added = await cmd('git', ['worktree', 'add', worktree, '-b', branch], { cwd });
  if (added.code === 0) return { reused: false };
  const failure = (added.stderr || added.stdout || 'git worktree add failed').trim();
  const dir = path.resolve(cwd, worktree);
  if (fs.existsSync(dir)) {
    const own = await gitCommonDir(cwd, cmd);
    const theirs = await gitCommonDir(dir, cmd);
    if (own && theirs && own !== theirs) return { error: `${dir} belongs to another repository` };
    const problem = await worktreeProblem(cmd, dir, branch, symlinks);
    return problem ? { error: problem } : { reused: true };
  }
  const known = await cmd('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd });
  if (known.code !== 0) return { error: failure };
  const attached = await cmd('git', ['worktree', 'add', worktree, branch], { cwd });
  if (attached.code !== 0) return { error: (attached.stderr || attached.stdout || failure).trim() };
  return { reused: true };
}

function markTaskStatus(raw, id, status) {
  if (!raw || !Array.isArray(raw.tasks)) return false;
  const t = raw.tasks.find((x) => x && x.id === id);
  if (!t) return false;
  t.status = status;
  return true;
}

function formatDispatch(r) {
  const target = r.remoteWorktree && r.remoteWorktree !== r.worktree
    ? `${r.remoteWorktree} (mac; local ${r.worktree})`
    : r.worktree;
  if (r.action === 'would-dispatch') return `would dispatch ${r.id} -> ${target} (branch ${r.branch})`;
  if (r.action === 'dispatched') {
    const pid = r.worker && r.worker.pid ? ` pid=${r.worker.pid}` : '';
    return `dispatched ${r.id} -> ${target}${pid}`;
  }
  if (r.action === 'queued') return `queued ${r.id}: ${r.reason}`;
  if (r.action === 'held') return `held ${r.id}: host is full (${r.reason})`;
  return `failed ${r.id}: ${r.error}`;
}

// Find every pending task whose dependencies are done, cut a worktree for it,
// and launch a headless worker there. `--dry-run` prints the plan and touches
// nothing.
async function dispatch(argv = [], deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  // Skipping the plan gate is a human act, so a worker may not do it. Refused
  // before the plan is read, so nothing is touched.
  if ((argv.includes('--force') || deps.forceApproval === true) && isWorkerEnv(deps)) {
    return refuseWorker('tasks dispatch --force', stderr);
  }
  const json = argv.includes('--json');
  const dryRun = argv.includes('--dry-run') || deps.dryRun === true;
  const cwd = deps.cwd || process.cwd();
  const given = flagValue(argv, '--file') || deps.file;
  const file = given || taskFile();
  // The checkout, not the directory typed in, holds the config and .worktrees.
  const checkout = checkoutRoot(cwd) || cwd;
  const root = flagValue(argv, '--root') || deps.root || path.join(checkout, '.worktrees');
  const cmd = deps.execFile || execFileP;
  const spawnHeadless = deps.spawnHeadless || runner.spawnHeadless;
  const remote = deps.t3Remote || require('./t3remote');
  const cfg = deps.config || config.loadConfig().config;
  const remoteSettings = remote.settings({ config: cfg });
  const skillIdx = deps.skillsIndex === undefined ? skillsIndex.loadIndex() : deps.skillsIndex;

  let raw;
  try {
    raw = load(file);
  } catch (e) {
    stderr.write(`roostr tasks: ${e.message}\n`);
    return 1;
  }
  const checked = validate(raw, { index: skillIdx });
  if (checked.errors.length) {
    for (const e of checked.errors) stderr.write(`roostr tasks: ${e}\n`);
    return 2;
  }

  const done = new Set(checked.tasks.filter((t) => t.status === 'done').map((t) => t.id));
  const allReady = checked.tasks.filter((t) => t.status === 'pending' && (t.depends_on || []).every((d) => done.has(d)));
  // Never flood the box: count what is already working and cap the wave. The
  // default is deliberately small; a wider wave is an explicit choice.
  const maxRaw = Number(flagValue(argv, '--max') || process.env.ROOSTR_TASKS_MAX || 4);
  const max = Number.isFinite(maxRaw) && maxRaw > 0 ? Math.floor(maxRaw) : 4;
  const working = checked.tasks.filter((t) => t.status === 'working').length;
  const slots = Math.max(0, max - working);
  const ready = allReady.slice(0, slots);
  const keepGoing = argv.includes('--keep-going');

  // A task nobody can check does not start, and holds its whole wave with it.
  // Checked before the approval gate, so a dry run of a draft plan reports it.
  // Outside a git checkout there is no repo to look in, and nothing can launch.
  const fileRepo = given ? fileCheckout(file) : null;
  const repo = fileRepo || checkoutRoot(cwd);
  const unchecked = repo && !fs.existsSync(path.join(repo, 'verify.sh')) ? ready.filter((t) => !t.verify) : [];
  if (unchecked.length) {
    for (const t of unchecked) stderr.write(`roostr tasks: blocked ${t.id}: no verify command and the repo has no verify.sh\n`);
    stderr.write('roostr tasks: nothing dispatched; add a `verify` command to the task or a verify.sh to the repo\n');
    return 3;
  }
  // Worktrees are cut where this runs, so that must be the plan's repository.
  if (await outsideRepo(fileRepo, cwd)) {
    stderr.write(`roostr tasks: ${cwd} and ${file} are not the same git repository; nothing dispatched\n`);
    return 1;
  }

  // From one of this plan's task worktrees the new one would be nested inside
  // it, and merging the outer task would delete it with its uncommitted work.
  if (path.basename(path.dirname(checkout)) === '.worktrees' && checked.tasks.some((t) => t.id === path.basename(checkout))) {
    stderr.write(`roostr tasks: ${checkout} is a task worktree; nothing dispatched, run this from the base checkout\n`);
    return 1;
  }

  // A dispatch wave is gated on the plan the human actually read. `--force`
  // exists for a repair run, and says so.
  const gate = approvalStatus(raw, { root: briefRoot(file, cwd) });
  if (gate.ok && gate.legacy && ready.length) {
    stderr.write('roostr tasks: warning: this approval predates brief hashing, so brief edits are not covered; re-approve to cover them\n');
  }
  const forced = argv.includes('--force') || deps.forceApproval === true;
  if (!forced && !gate.ok && ready.length) {
    for (const t of ready) stderr.write(`roostr tasks: blocked ${t.id}: ${gate.reason}\n`);
    stderr.write('roostr tasks: run `roostr tasks approve` after review, or add --force\n');
    return 3;
  }
  if (forced && !gate.ok) {
    stderr.write(`roostr tasks: warning: ${gate.reason}, dispatching anyway\n`);
    // Skipping the gate takes what approving takes: a terminal and a typed y.
    // A dry run or an empty wave launches nothing, so it asks nothing.
    if (!dryRun && ready.length) {
      const stdin = deps.stdin || process.stdin;
      if (!(stdin && stdin.isTTY) || !(stdout && stdout.isTTY)) {
        stderr.write('roostr tasks: --force needs an interactive terminal; a person must run it and answer the prompt\n');
        return 4;
      }
      const talk = json ? stderr : stdout;
      talk.write(`launching without approval: ${ready.map((t) => t.id).join(', ')}\n`);
      const ask = deps.ask || ((q) => askLine(q, stdin, talk));
      const answer = String((await ask('Dispatch without plan approval? [y/N] ')) || '').trim().toLowerCase();
      if (answer !== 'y' && answer !== 'yes') {
        stderr.write('roostr tasks: nothing dispatched\n');
        return 1;
      }
    }
  }

  const crewPath = flagValue(argv, '--crew') || deps.crewFile || crewfile.findCrewFile(cwd);
  const crew = crewPath ? crewfile.loadCrew(crewPath) : null;
  const env = deps.env || process.env;
  // Every dispatched worker must carry an owner: the explicit --owner, else the
  // orchestrator already registered for this cwd, else the crew's orchestrator,
  // else the T3 thread the dispatch ran in. A worker with no owner cannot be
  // scoped by `roostr wait --owner`. A thread owner is recorded on the worker
  // but never registered as an orchestrator row of its own.
  const explicitOwner = text(flagValue(argv, '--owner') || deps.owner, 80);
  const registeredOwner = explicitOwner ? null : findOrchestratorForCwd(cwd, deps);
  const crewOwner = explicitOwner || registeredOwner ? null : text(crew && crew.orchestrator, 80);
  const thread = explicitOwner || registeredOwner || crewOwner ? null : threadOwner(env);
  const owner = explicitOwner || registeredOwner || crewOwner || thread || null;
  if (!dryRun && owner && !thread) registerOrchestratorOwner(owner, cwd, deps);

  const results = [];
  let failedWave = false;
  const memoryModule = deps.memory || memory;
  const memoryRoot = taskRepoRoot(file, cwd);
  const memoryConfig = memorySettings({ config: cfg, env });
  const memoryBank = memoryBankFor(memoryModule, memoryRoot, memoryConfig);
  const ledgerNote = deps.ledgerAppend || ((entry) => ledger.append(entry, deps.ledgerFile));
  const ignoreGovernor = argv.includes('--ignore-governor');
  let heldByHost = 0;
  for (const t of ready) {
    if (failedWave && !keepGoing) break;
    // A full host holds the rest of the wave rather than failing it: the tasks
    // stay pending and the next dispatch picks them up.
    if (!dryRun && (t.placement || 'ovh') === 'ovh' && !ignoreGovernor) {
      const sample = deps.hostSample ? deps.hostSample() : ram.hostCapacity();
      const gate = governor.checkCapacity({ config: deps.governorConfig, sample, env });
      if (!gate.allowed) {
        heldByHost = ready.length - ready.indexOf(t);
        stderr.write(`roostr tasks: host is full (${gate.reason}); holding ${heldByHost} task(s). Re-run later, or pass --ignore-governor\n`);
        results.push({ id: t.id, action: 'held', reason: gate.reason });
        break;
      }
    }
    const worktree = path.join(root, t.id);
    const branch = `crew/${t.id}`;
    const placement = t.placement || 'ovh';
    const attached = resolveSkills(t, cfg, skillIdx, cwd);
    // DeepSeek models run through dsh when the tool is not pinned; a tool that
    // cannot pass an effort records null in the ledger, registry and webhook.
    const taskTool = t.tool || capabilities.preferToolForModel('opencode', t.model);
    const effortDecision = capabilities.validateEffort(taskTool, t.model, t.effort);
    const runEffort = effortDecision.effort;
    if (effortDecision.warning) stderr.write(`roostr tasks: warning: task ${t.id}: ${effortDecision.warning}\n`);
    // A mac prompt must carry Mac paths, so the would-be target is shown too.
    const dryRemote = placement === 'mac' ? t3remote.mapPath(worktree, remoteSettings) : null;
    if (dryRun) {
      results.push({
        id: t.id,
        action: 'would-dispatch',
        worktree,
        branch,
        placement,
        skills: attached.map((s) => s.name),
        remoteWorktree: dryRemote || undefined,
      });
      continue;
    }
    // A mac task never falls back to OVH. A missing host is a clear failure; a
    // sleeping Mac keeps the task pending with a visible reason so a later
    // dispatch retries it.
    if (placement === 'mac') {
      if (!remoteSettings.sshHost) {
        failedWave = true;
        results.push({
          id: t.id,
          action: 'failed',
          worktree,
          branch,
          error: 'mac task needs an sshHost (set ROOSTR_T3_REMOTE_HOST or config t3Remote.sshHost)',
        });
        continue;
      }
      if (!(await remote.probe({ config: cfg }))) {
        results.push({ id: t.id, action: 'queued', worktree, branch, reason: 'mac offline' });
        continue;
      }
    }
    // Every path a mac worker will read or write is mapped before it crosses
    // the link: the worktree, the brief and report pointers, and each attached
    // skill. An absolute path outside cwdMap is refused here, before a worktree
    // is cut or a worker starts, and never silently left pointing at this box.
    let launchWorktree = worktree;
    let promptSkills = attached;
    let promptAttached = attached;
    let mapPath = null;
    let mapError = null;
    if (placement === 'mac') {
      mapPath = (p) => t3remote.mapPath(p, remoteSettings, { strict: true });
      try {
        launchWorktree = mapPath(worktree);
        // A skill lives in this box's library, which the Mac cannot read. It is
        // left out with a warning instead of failing the task; the worktree,
        // brief and report must still map.
        promptSkills = [];
        promptAttached = [];
        let inlinedBytes = 0;
        for (const s of attached) {
          try {
            promptSkills.push({ ...s, path: mapPath(s.path) });
            promptAttached.push(s);
          } catch {
            // The Mac cannot read this path, so the skill text travels in the
            // brief. A skill is never dropped for its size; a big total only warns.
            try {
              const body = fs.readFileSync(s.path, 'utf8');
              promptAttached.push({ ...s, inline: body });
              inlinedBytes += Buffer.byteLength(body);
            } catch {
              stderr.write(`roostr tasks: warning: task ${t.id}: skill ${s.name} could not be read to inline, left out of the brief\n`);
            }
          }
        }
        if (inlinedBytes > INLINE_WARN_BYTES) {
          stderr.write(`roostr tasks: warning: task ${t.id}: ${inlinedBytes} bytes of skill text are inlined for the Mac\n`);
        }
        if (t.brief) mapPath(t.brief);
        if (t.report) mapPath(t.report);
      } catch (e) {
        mapError = e.message;
      }
    }
    if (mapError) {
      failedWave = true;
      results.push({ id: t.id, action: 'failed', worktree, branch, error: mapError });
      continue;
    }
    // A worker alias is cosmetic and optional. Any failure here leaves it null
    // and the dispatch goes ahead with the worker id as its display name.
    const workerName = drawWorkerName(cfg, nameExcludes(owner, t.id, deps), deps);
    let worker = null;
    let error = null;
    let runId = null;
    let spawnRow = null;
    let baseSha = null;
    const symlinks = deps.worktreeSymlinks || readWorktreeSymlinks(checkout);
    try {
      const wt = await prepareWorktree(cmd, { cwd, worktree, branch, symlinks });
      if (wt.error) {
        error = wt.error;
      } else {
        // A reused branch keeps the base it was first cut from.
        const recorded = wt.reused ? t.baseSha : null;
        const rev = recorded
          ? { code: 0, stdout: recorded }
          : await cmd('git', wt.reused ? ['merge-base', 'HEAD', branch] : ['rev-parse', 'HEAD'], { cwd });
        if (rev.code === 0 && rev.stdout.trim()) baseSha = rev.stdout.trim();
        symlinkWorktreeAssets(checkout, worktree, symlinks);
        // The run id exists before the launch, so the worker's environment,
        // the registry row and the ledger row agree.
        runId = ledger.newRunId();
        // A task that already ran is dispatched again as a new attempt with its
        // own run, so each attempt is scored against its own model.
        const prior = Array.isArray(raw.tasks) ? raw.tasks.find((x) => x && x.id === t.id) : null;
        const parentRunId = prior && prior.runId ? prior.runId : null;
        const attempt = parentRunId ? evidence.attemptOf(prior.attempt) + 1 : 1;
        spawnRow = {
          runId,
          attempt,
          parentRunId,
          at: new Date().toISOString(),
          paneId: t.id,
          task: t.id,
          role: 'worker',
          kind: t.kind || 'feature',
          tool: taskTool,
          model: t.model || null,
          effort: t.effort || null,
          skills: attached.map((s) => ({ name: s.name, hash: s.hash, bytes: s.bytes })),
        };
        // Recall is fail-soft: any error or timeout yields no block and a
        // ledger note, never a failed dispatch.
        let memoryBlock = null;
        try {
          const recalled = await recallForPrompt(t, {
            memory: memoryModule,
            bank: memoryBank,
            cwd: memoryRoot,
            config: cfg,
            env,
            fetch: deps.fetch,
            spoolFile: deps.spoolFile,
            now: deps.now,
          });
          memoryBlock = recalled.block;
          if (recalled.error) {
            ledgerNote({
              at: new Date().toISOString(),
              event: 'memory_recall',
              task: t.id,
              bank: memoryBank,
              result: 'skip',
              reason: recalled.error,
            });
          }
        } catch (e) {
          ledgerNote({
            at: new Date().toISOString(),
            event: 'memory_recall',
            task: t.id,
            bank: memoryBank,
            result: 'skip',
            reason: e && e.message ? e.message : String(e),
          });
        }
        const rejectionNote = cleanRejectionNote(prior && prior.rejectionNote);
        const out = await spawnHeadless({
          id: t.id,
          runId,
          name: workerName || undefined,
          kind: taskTool,
          task: buildTaskPrompt(t, worktree, promptAttached, {
            ...(mapPath ? { mapPath } : {}),
            ...(memoryBlock ? { memory: memoryBlock } : {}),
            ...(rejectionNote ? { rejectionNote } : {}),
            memoryHint: memoryConfig.enabled,
          }),
          skills: promptSkills,
          cwd: worktree,
          model: t.model || null,
          effort: runEffort,
          placement,
          placementReason: placement === 'mac' ? 'task is mac-marked' : null,
          owner: owner || null,
          orchestrator: owner || deps.orchestrator || 'head-honcho',
          ungoverned: ignoreGovernor,
          registryFile: deps.registryFile,
          logsDir: deps.logsDir,
          remote: placement === 'mac' ? remoteSettings : undefined,
        }, deps.spawnDeps || {});
        if (out && out.error) error = out.error;
        else {
          worker = out;
          try {
            ledger.recordSpawn(spawnRow, deps.ledgerFile);
          } catch (e) {
            // The worker is live: report the lost row, never fail the dispatch.
            stderr.write(`roostr tasks: warning: task ${t.id}: spawn row not written: ${e.message}\n`);
          }
        }
      }
    } catch (e) {
      error = e.message;
      if (process.env.T3REMOTE_DEBUG) console.error(e.stack);
    }
    if (error) {
      failedWave = true;
      results.push({ id: t.id, action: 'failed', worktree, branch, error });
    } else {
      // Saved as soon as the worker is live, onto the file as it is now: an
      // approval or edit made while this wave was in flight must survive.
      const record = (fresh) => {
        const rawTask = Array.isArray(fresh.tasks) ? fresh.tasks.find((x) => x && x.id === t.id) : null;
        if (!rawTask) return false;
        // reworkCount is the task's count of rejected attempts; reject adds it.
        // Counting the re-dispatch as well scored one rejection twice.
        rawTask.attempt = spawnRow.attempt;
        if (spawnRow.parentRunId) rawTask.parentRunId = spawnRow.parentRunId;
        else delete rawTask.parentRunId;
        rawTask.runId = runId;
        rawTask.worktree = portableWorktree(worktree, cwd);
        if (baseSha) rawTask.baseSha = baseSha;
        // New work has not been reviewed.
        delete rawTask.acceptedAt;
        delete rawTask.acceptedSha;
        return markTaskStatus(fresh, t.id, 'working');
      };
      try {
        state.updateTaskFile(file, record);
      } catch (e) {
        stderr.write(`roostr tasks: could not update ${file}: ${e.message}\n`);
      }
      try {
        webhooks.emit('worker.spawned', {
          worker_id: t.id,
          pane_id: t.id,
          task: t.id,
          agent: taskTool,
          model: t.model || null,
          effort: runEffort,
          run_id: runId,
          status: 'working',
          severity: 'info',
        }).catch(() => {});
      } catch {
        // Webhooks never fail a dispatch.
      }
      results.push({
        id: t.id,
        action: 'dispatched',
        worktree,
        remoteWorktree: placement === 'mac' ? launchWorktree : undefined,
        branch,
        worker,
        runId,
        skills: attached.map((s) => s.name),
      });
    }
  }
  if (allReady.length > ready.length) {
    stderr.write(`roostr tasks: ${allReady.length - ready.length} ready task(s) held by the concurrency cap (${max})\n`);
  }

  if (json) {
    stdout.write(JSON.stringify({
      dispatched: results.filter((r) => r.action === 'dispatched').length,
      queued: results.filter((r) => r.action === 'queued').length,
      held: heldByHost,
      results,
    }, null, 2) + '\n');
  } else if (results.length === 0) {
    stdout.write('no pending tasks are ready (nothing pending, or dependencies unfinished)\n');
  } else {
    for (const r of results) stdout.write(formatDispatch(r) + '\n');
  }
  return results.some((r) => r.action === 'failed') ? 1 : 0;
}

function resolveVerifyCwd(id, rawTask, baseCwd, argv = [], deps = {}) {
  const explicitCwd = flagValue(argv, '--cwd') || deps.verifyCwd || null;
  if (explicitCwd) return path.resolve(deps.cwd || baseCwd, explicitCwd);
  const wtRoot = flagValue(argv, '--root') || deps.root || path.join(baseCwd, '.worktrees');
  const main = mainRepoRoot(baseCwd);
  const candidates = [
    storedWorktree(rawTask && rawTask.worktree, baseCwd),
    path.resolve(baseCwd, wtRoot, id),
    path.join(main, '.worktrees', id),
  ];
  // Never the main checkout or a bare current directory: it would check
  // something else and could pass.
  return candidates.find((dir) => dir && fs.existsSync(dir) && realOrSelf(dir) !== realOrSelf(main)) || null;
}

// The owns gate starts where the branch leaves the main checkout (the merge
// base of its HEAD and the branch tip). A branch rebased onto a newer base is
// then not charged with the base's own commits, and a stored baseSha moved
// forward onto the branch (not an ancestor of the fork point) cannot hide task
// commits. The recorded commit is kept only when there is no usable fork point,
// or the fork point is the tip itself (nothing of the branch's own to diff).
async function gateBase(cmd, dir, baseSha) {
  if (!baseSha) return baseSha;
  const main = mainRepoRoot(dir);
  if (realOrSelf(main) === realOrSelf(dir)) return baseSha;
  const read = async (args, cwd) => {
    const run = await cmd('git', args, { cwd });
    return run && run.code === 0 ? String(run.stdout || '').trim() : null;
  };
  const base = await read(['rev-parse', 'HEAD'], main);
  const tip = await read(['rev-parse', 'HEAD'], dir);
  const fork = base && tip ? await read(['merge-base', base, tip], dir) : null;
  if (!fork || fork === baseSha || fork === tip) return baseSha;
  return fork;
}

// The commit `dir` has checked out, or '' when it cannot be read.
async function headSha(cmd, dir) {
  const run = await cmd('git', ['rev-parse', 'HEAD'], { cwd: dir });
  const sha = run && run.code === 0 ? String(run.stdout || '').trim() : '';
  return /^[0-9a-f]{40,64}$/.test(sha) ? sha : '';
}

// The latest verify row for this run AND this task: a pass recorded for another
// task under a transplanted runId never counts.
function latestTaskVerify(entries, runId, id) {
  if (!runId || !Array.isArray(entries)) return null;
  let last = null;
  for (const e of entries) {
    if (e && e.event === 'verify' && e.runId === runId && e.task === id) last = e;
  }
  return last;
}

// Verify one task: its diff must stay inside its owns, then the repo's
// verify.sh runs with HERDR_ENV unset. The outcome is appended to the ledger.
async function verifyTask(argv = [], deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const json = argv.includes('--json');
  const id = positional(argv);
  // A verify pass is the label accept stacks on, so a worker cannot mint one.
  if (isWorkerEnv(deps)) return refuseWorker('tasks verify', stderr);
  if (!id) {
    stderr.write('usage: roostr tasks verify <task-id> [--file <path>] [--cwd <dir>] [--json]\n');
    return 2;
  }
  const given = flagValue(argv, '--file') || deps.file;
  const file = given || taskFile();
  const cwd = deps.cwd || process.cwd();
  const fileRepo = given ? fileCheckout(file) : null;
  const cmd = deps.execFile || execFileP;
  const ledgerAppend = deps.ledgerAppend || ((entry) => ledger.append(entry, deps.ledgerFile));

  let raw;
  try {
    raw = load(file);
  } catch (e) {
    stderr.write(`roostr tasks: ${e.message}\n`);
    return 1;
  }
  const task = validate(raw).tasks.find((t) => t.id === id);
  if (!task) {
    stderr.write(`roostr tasks: unknown task ${id}\n`);
    return 2;
  }
  const rawTask = Array.isArray(raw.tasks) ? raw.tasks.find((t) => t && t.id === id) : null;
  const runId = (rawTask && rawTask.runId) || task.runId || null;
  // Rework belongs to the attempt that caused it: a verify of this run adds none.
  const rework = 0;
  const attempt = evidence.attemptOf(rawTask && rawTask.attempt);
  const baseSha = (rawTask && rawTask.baseSha) || task.baseSha || null;
  const wtRoot = flagValue(argv, '--root') || deps.root;
  const verifyCwd = resolveVerifyCwd(id, rawTask, fileRepo || cwd, [], {
    cwd,
    root: wtRoot ? path.resolve(cwd, wtRoot) : null,
    verifyCwd: flagValue(argv, '--cwd') || deps.verifyCwd,
  });
  if (!verifyCwd) {
    stderr.write(`roostr tasks: cannot find the worktree of ${id} (no stored path, no .worktrees/${id}); pass --cwd <dir>\n`);
    return 1;
  }
  // Every directory must belong to the task file's repository. One named with
  // --cwd must also have the task's branch checked out: --cwd is not a bypass.
  const flagCwd = flagValue(argv, '--cwd');
  const explicit = Boolean(flagCwd || deps.verifyCwd);
  const repo = fileRepo || (explicit ? checkoutRoot(cwd) : null);
  if (flagCwd && !repo) {
    stderr.write(`roostr tasks: cannot tell which repository ${file} belongs to; nothing was verified\n`);
    return 1;
  }
  if (await outsideRepo(repo, verifyCwd)) {
    stderr.write(`roostr tasks: ${verifyCwd} and ${file} are not the same git repository; nothing was verified\n`);
    return 1;
  }
  if (flagCwd) {
    const head = await cmd('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd: verifyCwd });
    const branch = head && head.code === 0 ? String(head.stdout || '').trim() : '';
    if (branch !== `crew/${id}`) {
      stderr.write(`roostr tasks: ${verifyCwd} does not have crew/${id} checked out${branch ? ` (it is on ${branch})` : ''}; nothing was verified\n`);
      return 1;
    }
  }
  // A task's own verify command is plan content: it runs only under a current
  // approval of the plan that carries it.
  if (task.verify) {
    const approval = approvalStatus(raw, { root: briefRoot(file, cwd) });
    if (!approval.ok) {
      stderr.write(`roostr tasks: refused to run the verify command of ${id}: ${approval.reason}; approve the plan first\n`);
      return 1;
    }
  }

  const symlinks = readWorktreeSymlinks(mainRepoRoot(verifyCwd));
  const changed = await changedFiles(cmd, verifyCwd, await gateBase(cmd, verifyCwd, baseSha));
  const gate = checkOwns(changed, task.owns);
  const at = new Date().toISOString();

  if (!gate.ok) {
    if (json) {
      stdout.write(JSON.stringify({ task: id, result: 'blocked', gate: 'owns', cwd: verifyCwd, offenders: gate.offenders }, null, 2) + '\n');
    } else {
      stdout.write(`owns gate failed for ${id}: ${gate.offenders.length} changed file(s) outside owns\n`);
      for (const f of gate.offenders) stdout.write(`  unowned: ${f}\n`);
    }
    ledgerAppend({ at, event: 'verify', stage: 'verify', runId, task: id, result: 'blocked', gate: 'owns', offenders: gate.offenders });
    if (runId) {
      ledgerAppend({ at, event: 'outcome', stage: 'verify', label: 'L1', runId, attempt, outcome: 'fail', rework, cost: null, durationMs: null, note: 'owns gate failed' });
    }
    // A blocked gate is a terminal outcome for the task, so it leaves a memory
    // trace just like a done task. Fire-and-forget.
    retainTaskOutcome(rawTask || task, 'blocked', {
      file,
      cwd,
      worktree: verifyCwd,
      reason: `owns gate failed, changed outside owns: ${gate.offenders.slice(0, 5).join(', ')}`,
      ledgerAppend,
      memory: deps.memory,
      config: deps.config,
      env: deps.env,
      fetch: deps.fetch,
      spoolFile: deps.spoolFile,
      now: deps.now,
    }).catch(() => {});
    return 1;
  }

  // A pass names one exact commit, so the tree must hold nothing uncommitted.
  const dirty = await dirtyPaths(cmd, verifyCwd, symlinks).catch(() => null);
  if (!dirty || dirty.length) {
    const why = dirty ? `worktree is dirty (${dirty.slice(0, 5).join(', ')})` : 'git status failed';
    if (json) {
      stdout.write(JSON.stringify({ task: id, result: 'blocked', gate: 'clean', cwd: verifyCwd, dirty: dirty || [] }, null, 2) + '\n');
    } else {
      stdout.write(`verify ${id}: blocked, ${why}; commit the work and verify again\n`);
    }
    ledgerAppend({ at, event: 'verify', stage: 'verify', runId, task: id, result: 'blocked', gate: 'clean', dirty: (dirty || []).slice(0, 20) });
    return 1;
  }
  const verifiedSha = await headSha(cmd, verifyCwd);

  // Worker-owned code runs with the worker's allow-listed environment, never
  // the operator's: same scrub as a spawn, and marked as a worker.
  const source = deps.verifyEnvSource || process.env;
  const verifyEnv = { ...capabilities.allowedEnv(task.tool || 'custom', source), ROOSTR_WORKER: '1' };
  const verifyArgs = task.verify
    ? ['-u', 'HERDR_ENV', 'sh', '-c', task.verify]
    : ['-u', 'HERDR_ENV', './verify.sh'];
  const run = await cmd('env', verifyArgs, { cwd: verifyCwd, env: verifyEnv, timeout: deps.verifyTimeoutMs || 10 * 60 * 1000 });
  // A pass without a readable commit is recorded, but accept refuses it.
  const result = run.code === 0 ? 'pass' : 'fail';
  ledgerAppend({ at, event: 'verify', stage: 'verify', runId, task: id, result, gate: 'ok', changed: changed.length, exitCode: run.code, ...(verifiedSha ? { verifiedSha } : {}) });
  if (runId) {
    ledgerAppend({ at, event: 'outcome', stage: 'verify', label: 'L1', runId, attempt, outcome: result, rework, cost: null, durationMs: null, note: null });
  }

  if (json) {
    stdout.write(JSON.stringify({ task: id, result, gate: 'ok', cwd: verifyCwd, changed: changed.length, exitCode: run.code, verifiedSha: verifiedSha || null }, null, 2) + '\n');
  } else if (result === 'pass') {
    stdout.write(`verify ${id}: pass at ${verifiedSha ? verifiedSha.slice(0, 12) : 'an unreadable commit'} (${changed.length} changed file(s), all owned)\n`);
  } else {
    stdout.write(`verify ${id}: fail (${task.verify ? 'verify command' : 'verify.sh'} exit ${run.code})\n`);
    if (run.stdout) stdout.write(run.stdout.slice(-4000));
  }
  return result === 'pass' ? 0 : 1;
}

function resolveAutoAccept(task, now = new Date()) {
  if (!task || (task.kind !== 'docs' && task.kind !== 'tests')) return false;
  if (!(task.verifyPassed === true || task.verifyResult === 'pass')) return false;
  if (task.ownsClean === false) return false;
  if (task.reviewedAt || task.reviewOutcome) return false;
  if (!task.verifiedAt) return false;
  const verifiedMs = new Date(task.verifiedAt).getTime();
  const nowMs = (now instanceof Date ? now : new Date(now)).getTime();
  if (!Number.isFinite(verifiedMs) || !Number.isFinite(nowMs)) return false;
  return nowMs - verifiedMs > 24 * 60 * 60 * 1000;
}

async function reviewTask(outcome, argv = [], deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const json = argv.includes('--json');
  const id = positional(argv);
  const cmdName = outcome === 'pass' ? 'accept' : 'reject';
  // Accepting or rejecting work is the reviewer's call, never the worker's.
  if (isWorkerEnv(deps)) return refuseWorker(`tasks ${cmdName}`, stderr);
  if (!id) {
    stderr.write(`usage: roostr tasks ${cmdName} <task-id> [--file <path>] [--rework N]${outcome === 'pass' ? ' [--cost N]' : ''} [--note "<text>"] [--json]\n`);
    return 2;
  }
  const file = flagValue(argv, '--file') || deps.file || taskFile();
  const ledgerAppend = deps.ledgerAppend || ((entry) => ledger.append(entry, deps.ledgerFile));

  let raw;
  try {
    raw = load(file);
  } catch (e) {
    stderr.write(`roostr tasks: ${e.message}\n`);
    return 1;
  }
  const rawTask = Array.isArray(raw.tasks) ? raw.tasks.find((t) => t && t.id === id) : null;
  if (!rawTask) {
    stderr.write(`roostr tasks: unknown task ${id}\n`);
    return 2;
  }
  // Accept is an L2 label stacked on L1: the run being accepted must have a
  // passing `tasks verify` of its own. A pass on an earlier attempt, or a later
  // failing verify of this one, does not count.
  if (outcome === 'pass') {
    let entries = [];
    try {
      entries = deps.readLedger ? deps.readLedger() : ledger.readEntries(deps.ledgerFile);
    } catch {
      entries = [];
    }
    const last = rawTask.runId ? latestTaskVerify(entries, rawTask.runId, id) : null;
    let why = null;
    if (!rawTask.runId) why = 'it has no run id (never dispatched)';
    else if (!last) why = `run ${rawTask.runId} has no verify`;
    else if (last.result !== 'pass') why = `the last verify of run ${rawTask.runId} was ${last.result}`;
    else {
      // The pass covers one commit; anything committed after it is unverified.
      const tip = await branchTip(file, id, deps);
      if (!last.verifiedSha) why = `the passing verify of run ${rawTask.runId} recorded no commit`;
      else if (!tip) why = `cannot read the tip of crew/${id}`;
      else if (tip !== last.verifiedSha) why = `crew/${id} moved since the verify (verified ${last.verifiedSha.slice(0, 12)}, tip ${tip.slice(0, 12)})`;
    }
    if (why) {
      stderr.write(`roostr tasks accept: refused for ${id}: ${why}; run \`roostr tasks verify ${id}\` and accept after it passes\n`);
      return 1;
    }
  }

  const reworkRaw = flagValue(argv, '--rework');
  const costRaw = flagValue(argv, '--cost');
  const note = flagValue(argv, '--note') || null;
  const storedNote = cleanRejectionNote(note);
  const at = (deps.now ? deps.now() : new Date()).toISOString();

  let acceptedSha = '';
  const repo = outcome === 'pass' ? fileCheckout(file) : null;
  if (repo) {
    const run = await (deps.execFile || execFileP)('git', ['rev-parse', '--verify', '--quiet', `refs/heads/crew/${id}`], { cwd: repo });
    const sha = run.code === 0 ? String(run.stdout || '').trim() : '';
    if (/^[0-9a-f]{40,64}$/.test(sha)) acceptedSha = sha;
  }

  let row = null;
  try {
    raw = state.updateTaskFile(file, (fresh) => {
      const found = Array.isArray(fresh.tasks) ? fresh.tasks.find((t) => t && t.id === id) : null;
      // A re-dispatch since the read is a run nobody has reviewed.
      if (!found || found.runId !== rawTask.runId) return false;
      row = found;
      delete row.acceptedAt;
      delete row.acceptedSha;
      if (outcome === 'pass') {
        markTaskStatus(fresh, id, 'done');
        // `merge` needs this record, and the exact commit that was reviewed.
        row.acceptedAt = at;
        if (acceptedSha) row.acceptedSha = acceptedSha;
        delete row.rejectionNote;
      } else {
        markTaskStatus(fresh, id, 'pending');
        row.reworkCount = (row.reworkCount || 0) + 1;
        if (storedNote) row.rejectionNote = storedNote;
        else delete row.rejectionNote;
      }
      return true;
    });
  } catch (e) {
    stderr.write(`roostr tasks: could not update ${file}: ${e.message}\n`);
    return 1;
  }
  if (!row) {
    stderr.write(`roostr tasks ${cmdName}: ${id} changed while it was being reviewed; nothing written, run it again\n`);
    return 1;
  }

  // A batch is merged once nothing is still running, queued or in review. Then,
  // and only then, queue the one keeper that covers every uncovered done task.
  if (outcome === 'pass' && deps.keeper !== false) {
    const stillOpen = Array.isArray(raw.tasks)
      && raw.tasks.some((t) => t && ['working', 'pending', 'review'].includes(t.status));
    if (!stillOpen) {
      try {
        const result = await queueWikiKeeper(raw, {
          file,
          config: deps.config,
          now: deps.now,
          ledgerAppend,
          recommend: deps.recommend,
          execFile: deps.execFile,
          touched: deps.touched,
        });
        if (result.queued) state.updateTaskFile(file, (fresh) => addKeeper(fresh, result));
      } catch {
        // A keeper hiccup never fails the review.
      }
    }
  }

  // A done outcome leaves a short trace in the project bank. Fire-and-forget:
  // a retain failure spools locally and never fails the review.
  if (row.status === 'done' || row.status === 'blocked') {
    retainTaskOutcome(row, row.status, {
      file,
      reason: note,
      ledgerAppend,
      memory: deps.memory,
      config: deps.config,
      env: deps.env,
      fetch: deps.fetch,
      spoolFile: deps.spoolFile,
      now: deps.now,
    }).catch(() => {});
  }

  // Rework is scored per attempt: a rejection costs the rejected run one
  // rework, and an accepted attempt owes none unless the reviewer says so. The
  // task-wide reworkCount stays on the task and never lands on a later run.
  const rework = reworkRaw != null && Number.isFinite(Number(reworkRaw))
    ? Math.max(0, Number(reworkRaw))
    : (outcome === 'pass' ? 0 : 1);
  const cost = outcome === 'pass' && costRaw != null && Number.isFinite(Number(costRaw))
    ? Number(costRaw)
    : null;

  if (row.runId) {
    ledgerAppend({
      at,
      event: 'outcome',
      stage: 'review',
      label: 'L2',
      runId: row.runId,
      attempt: evidence.attemptOf(row.attempt),
      outcome,
      rework,
      cost,
      durationMs: null,
      note,
    });
  }

  if (json) {
    stdout.write(JSON.stringify({
      task: id,
      status: row.status,
      outcome,
      runId: row.runId || null,
      attempt: evidence.attemptOf(row.attempt),
      rework,
      reworkCount: row.reworkCount || 0,
    }, null, 2) + '\n');
  } else {
    stdout.write(`${cmdName} ${id}: ${row.status}${row.runId ? ` (runId ${row.runId})` : ''}\n`);
  }
  return 0;
}

// The commit refs/heads/crew/<id> points at in the tasks file's repository.
async function branchTip(file, id, deps = {}) {
  // Outside any checkout git fails here, so the accept is refused.
  const repo = fileCheckout(file) || path.dirname(path.resolve(file));
  const run = await (deps.execFile || execFileP)('git', ['rev-parse', '--verify', '--quiet', `refs/heads/crew/${id}`], { cwd: repo });
  const sha = run && run.code === 0 ? String(run.stdout || '').trim() : '';
  return /^[0-9a-f]{40,64}$/.test(sha) ? sha : '';
}

function acceptTask(argv = [], deps = {}) {
  return reviewTask('pass', argv, deps);
}

function rejectTask(argv = [], deps = {}) {
  return reviewTask('fail', argv, deps);
}

// The first directory at or below `dir` whose entries cannot be removed, or null.
function unwritableDir(dir) {
  try {
    fs.accessSync(dir, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const found = entry.isDirectory() ? unwritableDir(path.join(dir, entry.name)) : null;
      if (found) return found;
    }
    return null;
  } catch {
    return dir;
  }
}

// What would stop git removing the worktree or deleting the branch afterwards,
// or null. `git worktree list` puts the main checkout first.
async function removalProblem(cmd, { cwd, worktree, branch }) {
  const list = await cmd('git', ['worktree', 'list', '--porcelain', '-z'], { cwd });
  if (list.code !== 0) return `cannot list worktrees: ${(list.stderr || '').trim()}`;
  const target = realOrSelf(path.resolve(worktree));
  const entries = String(list.stdout || '').split('\0\0').filter(Boolean).map((block) => {
    const lines = block.split('\0');
    return {
      dir: realOrSelf(String(lines.find((l) => l.startsWith('worktree ')) || '').slice(9)),
      locked: lines.some((l) => l === 'locked' || l.startsWith('locked ')),
      branch: lines.includes(`branch refs/heads/${branch}`),
    };
  });
  const at = entries.findIndex((e) => e.dir === target);
  if (at < 0) return `${worktree} is not a worktree of this repository`;
  if (at === 0) return `${worktree} is the main checkout`;
  if (entries[at].locked) return `worktree ${worktree} is locked; \`git worktree unlock\` it first`;
  // An ignored nested worktree looks clean, and removing this one deletes it.
  const inner = entries.find((e, i) => i !== at && e.dir.startsWith(target + path.sep));
  if (inner) return `${inner.dir} is a worktree inside ${worktree}; move or remove it first`;
  const other = entries.find((e, i) => i !== at && e.branch);
  if (other) return `${branch} is also checked out in ${other.dir}`;
  // Removing the worktree also removes its own entry from the parent.
  try {
    fs.accessSync(path.dirname(target), fs.constants.W_OK | fs.constants.X_OK);
  } catch {
    return `${path.dirname(target)} is not writable`;
  }
  const stuck = unwritableDir(target);
  return stuck ? `${stuck} is not writable` : null;
}

// Checks that depend on the rebased commit, made before the base branch moves.
async function rebasedProblem(cmd, { cwd, worktree, branch, base }) {
  const index = await cmd('git', ['ls-files', '--stage', '-z'], { cwd: worktree });
  if (index.code !== 0) return `cannot read the index of ${worktree}`;
  const nested = String(index.stdout || '').split('\0')
    .filter((entry) => entry.startsWith('160000 '))
    .map((entry) => entry.slice(entry.indexOf('\t') + 1))
    .find((rel) => pathExists(path.join(worktree, rel, '.git')));
  const gitdir = await cmd('git', ['rev-parse', '--git-dir'], { cwd: worktree });
  if (nested || (gitdir.code === 0 && fs.existsSync(path.resolve(worktree, gitdir.stdout.trim(), 'modules')))) {
    return `worktree ${worktree} holds a submodule, which git cannot remove`;
  }
  // `branch -d` compares with the upstream when there is one, not with HEAD.
  const upstream = await cmd('git', ['rev-parse', '--symbolic-full-name', `${branch}@{upstream}`], { cwd });
  const name = upstream.code === 0 ? upstream.stdout.trim() : '';
  if (name && name !== `refs/heads/${base}`
    && (await cmd('git', ['merge-base', '--is-ancestor', `refs/heads/${branch}`, name], { cwd })).code !== 0) {
    return `${branch} tracks an upstream (${name}) without its commits, so git would not delete it`;
  }
  return null;
}

// The links dispatch made: untracked, so git would refuse the removal.
async function untrackedLinks(cmd, worktree, symlinks) {
  const found = [];
  for (const rel of symlinks.map(normalizeOwn).filter(Boolean)) {
    const run = await cmd('git', ['ls-files', '--others', '--exclude-standard', '-z', '--', rel], { cwd: worktree });
    if (String(run.stdout || '').split('\0').includes(rel) && isSymlink(rel, worktree)) {
      const at = path.join(worktree, rel);
      found.push({ at, to: fs.readlinkSync(at) });
    }
  }
  return found;
}

// Land an accepted task: rebase its branch onto the branch checked out here,
// fast-forward that branch, then remove the worktree and the task branch. It
// never forces and never pushes; `branch -d` refuses an unmerged branch.
// Everything that can be checked is checked before the base branch moves.
async function mergeTask(argv = [], deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  if (isWorkerEnv(deps)) return refuseWorker('tasks merge', stderr);
  const id = positional(argv);
  if (!id) {
    stderr.write('usage: roostr tasks merge <task-id> [--file <path>] [--root <dir>] [--json]\n');
    return 2;
  }
  const file = flagValue(argv, '--file') || deps.file || taskFile();
  const cwd = deps.cwd || process.cwd();
  const cmd = deps.execFile || execFileP;
  const refuse = (message, code = 1) => {
    stderr.write(`roostr tasks: ${message}\n`);
    return code;
  };
  const said = (run) => (run.stderr || run.stdout || '').trim();

  let raw;
  try {
    raw = load(file);
  } catch (e) {
    return refuse(e.message);
  }
  const task = Array.isArray(raw.tasks) ? raw.tasks.find((t) => t && t.id === id) : null;
  if (!task || !/^[a-z0-9][a-z0-9-]{0,79}$/.test(id)) return refuse(`unknown task ${id}`, 2);
  if (task.status !== 'done' || !task.acceptedAt) {
    return refuse(`${id} is not accepted (status ${task.status || 'pending'}); run \`roostr tasks accept ${id}\` first`);
  }

  const branch = `crew/${id}`;
  const fileRepo = fileCheckout(file);
  const wtRoot = flagValue(argv, '--root') || deps.root;
  const worktree = resolveVerifyCwd(id, task, fileRepo || cwd, [], { root: wtRoot ? path.resolve(cwd, wtRoot) : null });
  if (!worktree) return refuse(`cannot find the worktree of ${id}; nothing was merged`);
  // The tasks file, the base checkout and the worktree must be one repository.
  const repos = [];
  for (const dir of [fileRepo, cwd, worktree]) repos.push(dir ? await gitCommonDir(dir, cmd) : null);
  if (!repos[0] || repos.some((r) => r !== repos[0])) {
    return refuse(`${file}, ${cwd} and ${worktree} are not the same git repository; nothing was merged`);
  }
  const tip = await cmd('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd });
  if (tip.code !== 0) return refuse(`cannot read ${branch}; nothing was merged`);
  const original = tip.stdout.trim();
  if (original !== task.acceptedSha) {
    return refuse(`${branch} is at ${original} but the accepted commit is ${task.acceptedSha || 'not recorded'}; review it and accept ${id} again; nothing was merged`);
  }
  const head = await cmd('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd });
  const base = head.code === 0 ? head.stdout.trim() : '';
  if (!base || base === branch) return refuse('run merge from a checkout of the base branch (HEAD is detached or is the task branch)');
  const baseSha = text(task.baseSha, 80);
  if (baseSha && (await cmd('git', ['merge-base', '--is-ancestor', baseSha, 'HEAD'], { cwd })).code !== 0) {
    return refuse(`${base} does not contain the commit ${id} was cut from; check out its base branch first`);
  }
  const symlinks = deps.worktreeSymlinks || readWorktreeSymlinks(checkoutRoot(cwd) || cwd);
  let problem;
  try {
    problem = await worktreeProblem(cmd, worktree, branch, symlinks)
      || await removalProblem(cmd, { cwd, worktree, branch });
  } catch (e) {
    problem = e.message;
  }
  if (problem) return refuse(`${problem}; nothing was merged`);

  const rebased = await cmd('git', ['-c', 'rebase.updateRefs=false', 'rebase', '--no-autostash', `refs/heads/${base}`], { cwd: worktree });
  if (rebased.code !== 0) {
    await cmd('git', ['rebase', '--abort'], { cwd: worktree });
    return refuse(`rebase of ${branch} onto ${base} failed and was aborted; nothing was merged\n${said(rebased)}`);
  }
  // Until the base branch moves, put the links and the task branch back on any
  // failure. `reset --keep` refuses to lose local changes.
  const unlinked = [];
  const undo = async (why, detail = '') => {
    const restored = await cmd('git', ['reset', '--keep', original], { cwd: worktree });
    for (const link of unlinked) {
      try {
        fs.symlinkSync(link.to, link.at);
      } catch {
        stderr.write(`roostr tasks: could not restore the link ${link.at}\n`);
      }
    }
    const left = restored.code === 0 ? 'nothing was merged' : `${branch} stays rebased, it was at ${original}`;
    return refuse(`${why}; ${left}${detail ? `\n${detail}` : ''}`);
  };
  try {
    const blocked = await rebasedProblem(cmd, { cwd, worktree, branch, base });
    if (blocked) return await undo(blocked);
    for (const link of await untrackedLinks(cmd, worktree, symlinks)) {
      fs.unlinkSync(link.at);
      unlinked.push(link);
    }
  } catch (e) {
    return undo(e.message);
  }
  const merged = await cmd('git', ['merge', '--ff-only', '--no-autostash', `refs/heads/${branch}`], { cwd });
  if (merged.code !== 0) return undo(`could not fast-forward ${base}`, said(merged));

  const removed = await cmd('git', ['worktree', 'remove', worktree], { cwd });
  if (removed.code !== 0) return refuse(`${branch} is merged into ${base}, but the worktree was not removed: ${said(removed)}`);
  const deleted = await cmd('git', ['branch', '-d', branch], { cwd });
  if (deleted.code !== 0) {
    return refuse(`${branch} is merged into ${base} and its worktree removed, but the branch was not deleted: ${said(deleted)}`);
  }

  if (argv.includes('--json')) {
    stdout.write(`${JSON.stringify({ task: id, merged: true, base, branch }, null, 2)}\n`);
  } else {
    stdout.write(`merge ${id}: ${branch} fast-forwarded into ${base}; worktree and branch removed\n`);
  }
  return 0;
}

async function archiveTasks(argv = [], deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const json = argv.includes('--json');
  const file = flagValue(argv, '--file') || deps.file || taskFile();

  let raw;
  try {
    raw = load(file);
  } catch (e) {
    stderr.write(`roostr tasks: ${e.message}\n`);
    return 1;
  }

  const allTasks = Array.isArray(raw.tasks) ? raw.tasks : [];
  const doneTasks = allTasks.filter((t) => t && t.status === 'done');
  const remaining = allTasks.filter((t) => !t || t.status !== 'done');

  if (doneTasks.length === 0) {
    if (json) {
      stdout.write(JSON.stringify({ archived: 0, remaining: remaining.length, archiveFile: null }, null, 2) + '\n');
    } else {
      stdout.write('archived 0 done task(s)\n');
    }
    return 0;
  }

  const now = deps.now ? deps.now() : new Date();
  const dateStr = now.toISOString().slice(0, 10);
  const archiveDir = deps.archiveDir || path.join(path.dirname(file), 'archive');
  const archiveFile = path.join(archiveDir, `${dateStr}.json`);

  // Archiving is the point a batch is fully merged away. Queue the keeper here
  // for the tasks the accept path did not already cover.
  let keeper = null;
  if (deps.keeper !== false) {
    const uncovered = doneTasks.filter((t) => !t.keeperId);
    if (uncovered.length) {
      try {
        const result = await queueWikiKeeper(raw, {
          file,
          merged: uncovered,
          config: deps.config,
          now: deps.now,
          ledgerAppend: deps.ledgerAppend,
          ledgerFile: deps.ledgerFile,
          recommend: deps.recommend,
          execFile: deps.execFile,
          touched: deps.touched,
        });
        if (result.queued) keeper = result;
      } catch {
        // A keeper hiccup never fails the archive.
      }
    }
  }

  // Move what is done now, not what was done before the keeper was built.
  let archived = 0;
  let left = 0;
  try {
    state.updateTaskFile(file, (fresh) => {
      if (keeper) addKeeper(fresh, keeper);
      const list = Array.isArray(fresh.tasks) ? fresh.tasks : [];
      const moving = list.filter((t) => t && t.status === 'done');
      fresh.tasks = list.filter((t) => !t || t.status !== 'done');
      archived = moving.length;
      left = fresh.tasks.length;
      if (!archived) return false;
      let archiveDoc = { version: 1, archivedAt: now.toISOString(), tasks: [] };
      if (fs.existsSync(archiveFile)) {
        // An unreadable archive throws here, so the active file is left alone.
        const existing = JSON.parse(fs.readFileSync(archiveFile, 'utf8'));
        if (existing && typeof existing === 'object' && Array.isArray(existing.tasks)) archiveDoc = existing;
      }
      archiveDoc.archivedAt = now.toISOString();
      archiveDoc.tasks = [...archiveDoc.tasks, ...moving];
      state.writeTaskFile(archiveFile, archiveDoc);
      return true;
    });
  } catch (e) {
    stderr.write(`roostr tasks: could not write archive: ${e.message}\n`);
    return 1;
  }

  if (json) {
    stdout.write(JSON.stringify({ archived, remaining: left, archiveFile }, null, 2) + '\n');
  } else {
    stdout.write(`archived ${archived} done task(s) to ${archiveFile} (${left} remaining)\n`);
  }
  return 0;
}

function main(argv = []) {
  const sub = argv[0];
  if (sub === 'dispatch') return dispatch(argv.slice(1));
  if (sub === 'approve') return approve(argv.slice(1));
  if (sub === 'verify') return verifyTask(argv.slice(1));
  if (sub === 'accept') return acceptTask(argv.slice(1));
  if (sub === 'reject') return rejectTask(argv.slice(1));
  if (sub === 'archive') return archiveTasks(argv.slice(1));
  if (sub === 'merge') return mergeTask(argv.slice(1));
  if (argv.includes('-h') || argv.includes('--help')) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }
  const json = argv.includes('--json');
  const file = flagValue(argv, '--file') || taskFile();
  let raw;
  try {
    raw = load(file);
  } catch (e) {
    process.stderr.write(`roostr tasks: ${e.message}\n`);
    return 1;
  }
  const checked = validate(raw, { index: skillsIndex.loadIndex() });
  if (checked.errors.length) {
    for (const e of checked.errors) process.stderr.write(`roostr tasks: ${e}\n`);
    return 2;
  }
  for (const wmsg of checked.warnings) process.stderr.write(`roostr tasks: warning: ${wmsg}\n`);
  const crewPath = flagValue(argv, '--crew') || crewfile.findCrewFile(process.cwd());
  const crew = crewPath ? crewfile.loadCrew(crewPath) : null;
  const rows = enrich(checked, { crew });
  if (json) {
    process.stdout.write(JSON.stringify({ plan: checked.plan, tasks: rows }, null, 2) + '\n');
  } else {
    process.stdout.write(`${checked.plan ? `plan: ${checked.plan}\n` : ''}${formatTable(rows)}\n`);
  }
  return 0;
}

module.exports = {
  TASK_FILE, STATUSES, USAGE, taskFile, load, validate, planHash, approvalStatus, approve,
  requestPlanApproval, planSummary, checkPlanRequest, applyPlanApproval, briefRoot, COVERS_BRIEFS,markTaskStatus, applyOverrides, enrich, formatTable, flagValue, main,
  execFileP, normalizeOwn, checkOwns, changedFiles, resolveVerifyCwd, dispatch, verifyTask, acceptTask, rejectTask, mergeTask, archiveTasks, resolveAutoAccept, resolveSkills, buildTaskPrompt,
  recallQueryFor, recallForPrompt, reportExcerpt, memoryBullets, taskMemorySummary, taskMemoryTags, memoryBankFor, retainTaskOutcome, taskRepoRoot,
  KEEPER_TITLE, KEEPER_OWNER, resolveKeeperNow, repoRootFor, keeperRows, countKeepersForDate, keeperAlreadyQueued, keeperCountToday, collectKeeperTouched, queueWikiKeeper, hasRepoWiki,
  REJECTION_NOTE_MAX, cleanRejectionNote,
};

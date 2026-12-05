'use strict';
// HTTP surface for the Web Workflows & Catalog view.
// Mirrors dashboard/src/skills-bridge.js: reads are session-gated, writes are
// CSRF/Origin-gated POSTs, and import/verify/trust/first-launch require a
// fresh WebAuthn passkey step-up token.

const fs = require('fs');
const os = require('os');
const path = require('path');
const workflowLibrary = require('../../src/workflow-library');
const skillChecker = require('../../scripts/skill-checker');

const BASE = '/agents/api/workflows';
const CATALOG_PATH = '/agents/api/catalog';

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function createWorkflowsBridge(deps = {}) {
  const roostrStateDir = typeof deps.roostrStateDir === 'string' ? deps.roostrStateDir : '';
  const execFileImpl = deps.execFile;
  const lib = workflowLibrary.createWorkflowLibrary({
    dir: roostrStateDir,
    ...(execFileImpl ? { execFile: execFileImpl } : {}),
  });
  const allowedRoots = Array.isArray(deps.allowedRoots) && deps.allowedRoots.length
    ? deps.allowedRoots.map((r) => path.resolve(r))
    : [path.resolve(path.join(os.homedir(), 'workspace')), path.resolve(os.homedir())];

  function ok(body, status = 200) {
    return { status, body: { ok: true, ...body } };
  }

  function fromError(err) {
    return { status: (err && err.statusCode) || 400, body: { error: (err && err.message) || 'failed' } };
  }

  function actorOf(session) {
    return (session && (session.label || session.sub)) || 'web';
  }

  function readSyncStatus() {
    try {
      const dir = path.dirname(lib.libraryFile());
      const raw = JSON.parse(fs.readFileSync(path.join(dir, 'sync-status.json'), 'utf8'));
      return raw && typeof raw === 'object' ? raw : null;
    } catch {
      return null;
    }
  }

  function listPayload() {
    return lib.list().map((w) => ({
      ...w,
      grantActive: Boolean(w.active && lib.hasLaunchGrant(w.name, w.active.hash)),
    }));
  }

  function catalogPayload(skillsList = []) {
    const skills = (Array.isArray(skillsList) ? skillsList : []).map((s) => ({
      ...s,
      kind: 'skill',
      sourceType: 'skill',
    }));
    const workflows = listPayload().map((w) => ({
      ...w,
      sourceType: `workflow:${w.kind || 'sop'}`,
    }));
    return [...skills, ...workflows];
  }

  async function handle({ method, pathname, body, session, steppedUp, skillsList } = {}) {
    if (!session) return { status: 401, body: { error: 'unauthorized' } };
    const parsed = new URL(`http://x${pathname || BASE}`);
    const fullPath = parsed.pathname;
    const isRead = method === 'GET' || method === 'HEAD';

    try {
      if (fullPath === CATALOG_PATH || fullPath === `${CATALOG_PATH}/`) {
        if (!isRead) return { status: 405, body: { error: 'method not allowed' } };
        return ok({ items: catalogPayload(skillsList), syncStatus: readSyncStatus() });
      }

      const urlPath = fullPath.slice(BASE.length) || '';

      if (urlPath === '' || urlPath === '/') {
        if (!isRead) return { status: 405, body: { error: 'method not allowed' } };
        return ok({ workflows: listPayload(), syncStatus: readSyncStatus() });
      }

      if (urlPath === '/queue') {
        if (!isRead) return { status: 405, body: { error: 'method not allowed' } };
        return ok({ items: lib.queue() });
      }

      if (urlPath === '/diff') {
        if (!isRead) return { status: 405, body: { error: 'method not allowed' } };
        return ok({ diff: lib.diff(parsed.searchParams.get('name') || '', parsed.searchParams.get('hash') || '') });
      }

      const namedDiffMatch = /^\/([^/]+)\/diff$/.exec(urlPath);
      if (namedDiffMatch) {
        if (!isRead) return { status: 405, body: { error: 'method not allowed' } };
        const wfName = decodeURIComponent(namedDiffMatch[1]);
        let hash = parsed.searchParams.get('hash') || '';
        if (!hash) {
          const found = lib.list().find((w) => w.name === wfName);
          hash = (found && found.latest && found.latest.hash) || '';
        }
        return ok({ diff: lib.diff(wfName, hash) });
      }

      if (!isRead && method !== 'POST') return { status: 405, body: { error: 'method not allowed' } };

      if (urlPath === '/import') {
        if (!steppedUp) return { status: 403, body: { error: 'passkey verification required' } };
        const input = body && (body.path || body.url);
        const out = await lib.importWorkflow(input, { subdir: body && body.subdir, actor: actorOf(session) });
        return ok({
          name: out.workflow.name,
          kind: out.workflow.kind,
          hash: out.revision.hash,
          state: out.workflow.state,
          existing: Boolean(out.existing),
        });
      }

      if (urlPath === '/verify') {
        if (!steppedUp) return { status: 403, body: { error: 'passkey verification required' } };
        const actor = actorOf(session);
        const items = Array.isArray(body && body.items)
          ? body.items
          : [{ name: body && body.name, hash: body && body.hash }];
        if (!items.length) return { status: 400, body: { error: 'no revisions selected' } };
        const hashes = items.map((i) => (i && i.hash) || null).filter(Boolean);
        if (items.length === 1) {
          const out = lib.verify(items[0].name, items[0].hash, { actor, note: body && body.note });
          return ok({ name: out.name, hash: out.revision.hash, state: 'verified', actor, hashes });
        }
        const out = lib.verifyBulk(items.map((i) => i && i.name), { actor, note: body && body.note });
        return ok({ ...out, actor, hashes });
      }

      if (urlPath === '/disable' || urlPath === '/enable') {
        const out = urlPath === '/disable'
          ? lib.disable(body && body.name)
          : lib.enable(body && body.name);
        return ok(out);
      }

      if (urlPath === '/trust') {
        if (body && body.trusted !== false && !steppedUp) {
          return { status: 403, body: { error: 'passkey verification required' } };
        }
        const out = body && body.trusted === false
          ? lib.untrust(body && body.source)
          : lib.trust(body && body.source);
        return ok(out);
      }

      if (urlPath === '/sync-index') {
        const synced = skillChecker.syncContextIndex({ dir: roostrStateDir || undefined });
        return ok({ file: synced.file, counts: synced.catalog.counts });
      }

      if (urlPath === '/intake') {
        if (!steppedUp) return { status: 403, body: { error: 'passkey verification required' } };
        const input = String((body && (body.url || body.path)) || '').trim();
        if (!input) return { status: 400, body: { error: 'repo path or https URL is required' } };
        const spec = lib.parseImportSpec(input);
        let evalDir = spec.root;
        let cleanup = null;
        if (spec.type === 'url') {
          const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-intake-'));
          cleanup = () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} };
          const runGit = deps.execFile || require('child_process').execFile;
          await new Promise((resolve, reject) => {
            runGit('git', ['clone', '--depth=1', spec.url, tmp], { timeout: 60000 }, (err, _out, errOut) => {
              if (err) return reject(new Error(`git clone failed: ${String(errOut || err.message).slice(0, 300)}`));
              resolve();
            });
          });
          evalDir = spec.subdir ? path.join(tmp, spec.subdir) : tmp;
        }
        try {
          const evaluation = skillChecker.evaluateCandidateDir(evalDir, { dir: roostrStateDir || undefined });
          return ok({ source: spec.source, evaluation });
        } finally {
          if (cleanup) cleanup();
        }
      }

      if (urlPath === '/launch') {
        const actor = actorOf(session);
        const wfName = String((body && body.workflow) || '').trim();
        const reqHash = String((body && body.hash) || '').trim().toLowerCase();
        if (!wfName || !reqHash) return { status: 400, body: { error: 'workflow and hash are required' } };

        const wf = lib.list().find((w) => w.name === wfName);
        if (!wf) return { status: 404, body: { error: `unknown workflow: ${wfName}` } };
        if (wf.state === 'disabled') return { status: 403, body: { error: `workflow ${wfName} is disabled` } };
        if (!wf.active || wf.active.hash !== reqHash) {
          return { status: 409, body: { error: 'hash does not match active verified revision' } };
        }

        const rawCwd = String((body && body.cwd) || process.cwd()).trim();
        let resolvedCwd;
        try {
          resolvedCwd = fs.realpathSync(path.resolve(rawCwd));
        } catch {
          return { status: 400, body: { error: `cwd does not exist: ${rawCwd}` } };
        }
        if (!allowedRoots.some((root) => isInside(root, resolvedCwd))) {
          return { status: 403, body: { error: 'cwd is outside allowed roots' } };
        }

        let granted = lib.hasLaunchGrant(wfName, reqHash);
        if (!granted) {
          if (!steppedUp) return { status: 403, body: { error: 'passkey verification required to grant launch for this revision' } };
          lib.grantLaunch(wfName, reqHash, actor);
          granted = true;
        }

        const targetHost = String((body && body.target_host) || os.hostname()).trim();
        const t0 = Date.now();
        let exitStatus = 0;
        let argv = [];
        let launchResult = null;
        if (typeof deps.launchFn === 'function') {
          launchResult = await deps.launchFn({ workflow: wf, hash: reqHash, target_host: targetHost, cwd: resolvedCwd, args: (body && body.args) || {}, thread_id: (body && body.thread_id) || null });
          argv = (launchResult && Array.isArray(launchResult.argv)) ? launchResult.argv : [];
          exitStatus = (launchResult && Number.isFinite(launchResult.exit_status)) ? launchResult.exit_status : 0;
        } else {
          argv = wf.kind === 'dag'
            ? ['roostr', 'tasks', '--file', wf.active.path]
            : ['roostr', 'workflows', 'show', wfName];
        }
        const execution = lib.recordExecution({
          actor,
          workflow: wfName,
          hash: reqHash,
          target_host: targetHost,
          cwd: resolvedCwd,
          argv,
          exit_status: exitStatus,
          duration_ms: Date.now() - t0,
        });
        return ok({ workflow: wfName, kind: wf.kind, hash: reqHash, granted, execution, result: launchResult });
      }

      return { status: 404, body: { error: 'not found' } };
    } catch (err) {
      return fromError(err);
    }
  }

  return { handle, base: BASE, catalogPath: CATALOG_PATH, library: lib, catalogPayload };
}

module.exports = { BASE, CATALOG_PATH, createWorkflowsBridge };

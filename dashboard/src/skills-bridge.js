'use strict';
// HTTP surface for the Web Skills view. Reads are session-gated; every write is
// a POST with the usual CSRF header and Origin, and verify additionally needs a
// fresh passkey step-up token (webhooks are not involved).
//
// The library logic lives in src/skill-library.js so the CLI and TUI share one
// source of truth. This file only maps request and response shapes.

const fs = require('fs');
const os = require('os');
const path = require('path');
const skillLibrary = require('../../src/skill-library');
const skillsIndex = require('../../src/skills-index');

const BASE = '/agents/api/skills';

function createSkillsBridge(deps = {}) {
  const roostrStateDir = typeof deps.roostrStateDir === 'string' ? deps.roostrStateDir : '';
  const execFileImpl = deps.execFile;
  const lib = skillLibrary.createLibrary({
    dir: roostrStateDir,
    ...(execFileImpl ? { execFile: execFileImpl } : {}),
  });

  function ok(body, status = 200) {
    return { status, body: { ok: true, ...body } };
  }

  function fromError(err) {
    return { status: (err && err.statusCode) || 400, body: { error: (err && err.message) || 'failed' } };
  }

  function actorOf(session) {
    return (session && (session.label || session.sub)) || 'web';
  }

  function listPayload() {
    const items = lib.list();
    const used = lib.usedBy();
    return items.map((s) => ({ ...s, usedBy: used[s.name] || [] }));
  }

  async function handle({ method, pathname, body, session, steppedUp } = {}) {
    if (!session) return { status: 401, body: { error: 'unauthorized' } };
    const parsed = new URL(`http://x${pathname || BASE}`);
    const urlPath = parsed.pathname.slice(BASE.length) || '';
    const isRead = method === 'GET' || method === 'HEAD';

    try {
      if (urlPath === '' || urlPath === '/') {
        if (!isRead) return { status: 405, body: { error: 'method not allowed' } };
        return ok({ skills: listPayload(), tasks: lib.pendingTasks() });
      }

      if (urlPath === '/queue') {
        if (!isRead) return { status: 405, body: { error: 'method not allowed' } };
        return ok({ items: lib.queue() });
      }

      if (urlPath === '/tasks') {
        if (!isRead) return { status: 405, body: { error: 'method not allowed' } };
        return ok({ tasks: lib.pendingTasks() });
      }

      if (urlPath === '/diff') {
        if (!isRead) return { status: 405, body: { error: 'method not allowed' } };
        return ok({ diff: lib.diff(parsed.searchParams.get('name') || '', parsed.searchParams.get('hash') || '') });
      }

      if (urlPath === '/dry-run') {
        if (!isRead) return { status: 405, body: { error: 'method not allowed' } };
        return ok(lib.dryRun(parsed.searchParams.get('taskId') || ''));
      }

      if (!isRead && method !== 'POST') return { status: 405, body: { error: 'method not allowed' } };

      if (urlPath === '/import') {
        const input = body && (body.path || body.url);
        const out = await lib.importSkill(input, { subdir: body && body.subdir, actor: actorOf(session) });
        return ok({
          name: out.skill.name,
          hash: out.revision.hash,
          state: out.skill.state,
          existing: Boolean(out.existing),
        });
      }

      if (urlPath === '/scan') {
        const rawDir = String((body && body.dir) || '').trim();
        if (!rawDir) return { status: 400, body: { error: 'directory path is required' } };
        const expanded = rawDir === '~'
          ? os.homedir()
          : rawDir.startsWith('~/')
            ? path.join(os.homedir(), rawDir.slice(2))
            : rawDir;
        const resolvedDir = path.resolve(expanded);
        let stat;
        try {
          stat = fs.statSync(resolvedDir);
        } catch {
          return { status: 400, body: { error: 'directory not found' } };
        }
        if (!stat.isDirectory()) return { status: 400, body: { error: 'directory not found' } };

        const existingMap = new Map(lib.list().map((s) => [s.name, s]));
        const candidates = [];
        if (fs.existsSync(path.join(resolvedDir, 'SKILL.md'))) {
          candidates.push(resolvedDir);
        }
        for (const entry of fs.readdirSync(resolvedDir, { withFileTypes: true })) {
          if (entry.name.startsWith('.')) continue;
          const sub = path.join(resolvedDir, entry.name);
          if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
          try {
            if (!fs.statSync(sub).isDirectory()) continue;
          } catch {
            continue;
          }
          if (fs.existsSync(path.join(sub, 'SKILL.md'))) candidates.push(sub);
        }

        const byName = new Map();
        for (const candidateDir of candidates) {
          const skillMd = path.join(candidateDir, 'SKILL.md');
          let source;
          let bytes = 0;
          try {
            bytes = fs.statSync(skillMd).size;
            source = fs.readFileSync(skillMd, 'utf8');
          } catch {
            continue;
          }
          const front = skillsIndex.parseFrontMatter(source);
          if (!front || byName.has(front.name)) continue;
          const existing = existingMap.get(front.name);
          byName.set(front.name, {
            name: front.name,
            description: front.description,
            tags: front.tags,
            bytes,
            path: candidateDir,
            imported: Boolean(existing),
            state: existing ? existing.state : null,
          });
        }
        const items = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
        return ok({ dir: resolvedDir, items });
      }

      if (urlPath === '/import-batch') {
        const paths = Array.isArray(body && body.paths) ? body.paths : [];
        if (!paths.length) return { status: 400, body: { error: 'no skills selected' } };
        if (paths.length > 100) return { status: 400, body: { error: 'at most 100 skills per batch' } };
        const actor = actorOf(session);
        const imported = [];
        const errors = [];
        for (const p of paths) {
          try {
            const out = await lib.importSkill(p, { actor });
            imported.push({
              name: out.skill.name,
              hash: out.revision.hash,
              state: out.skill.state,
              existing: Boolean(out.existing),
            });
          } catch (err) {
            errors.push({ path: String(p || ''), error: (err && err.message) || 'import failed' });
          }
        }
        return ok({ imported, errors });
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
        // Trust is a human act: it promotes every unverified revision of the
        // source, so a bare session is not enough.
        if (body && body.trusted !== false && !steppedUp) {
          return { status: 403, body: { error: 'passkey verification required' } };
        }
        const out = body && body.trusted === false
          ? lib.untrust(body && body.source)
          : lib.trust(body && body.source);
        return ok(out);
      }

      if (urlPath === '/attach') {
        const out = lib.attach(body && body.name, body && body.taskId, {
          // An unverified attach is the step-up exception, so it needs the
          // same fresh token as verify.
          allowUnverified: Boolean(body && body.allowUnverified) && Boolean(steppedUp),
        });
        return ok(out);
      }

      return { status: 404, body: { error: 'not found' } };
    } catch (err) {
      return fromError(err);
    }
  }

  return { handle, base: BASE, library: lib };
}

module.exports = { BASE, createSkillsBridge };

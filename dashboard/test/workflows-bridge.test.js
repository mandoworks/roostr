'use strict';
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createWorkflowsBridge } = require('../src/workflows-bridge');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-wf-bridge-'));

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('workflows bridge', () => {
  it('gates import, verify, and first launch on passkey step-up, then remembers grant until hash changes', async () => {
    const stateDir = path.join(tmpRoot, 'state');
    const allowedDir = path.join(tmpRoot, 'allowed');
    const outsideDir = path.join(tmpRoot, 'outside');
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const bridge = createWorkflowsBridge({
      roostrStateDir: stateDir,
      allowedRoots: [allowedDir],
    });
    const session = { sub: 'pio', label: 'Alice' };

    const wfFile = path.join(allowedDir, 'deploy.json');
    fs.writeFileSync(wfFile, JSON.stringify({
      name: 'deploy-flow',
      tasks: [{ id: 't1', depends_on: [] }],
    }));

    // Import requires passkey step-up
    const unauthImport = await bridge.handle({
      method: 'POST',
      pathname: '/agents/api/workflows/import',
      body: { path: wfFile },
      session,
      steppedUp: false,
    });
    assert.equal(unauthImport.status, 403);

    const imp = await bridge.handle({
      method: 'POST',
      pathname: '/agents/api/workflows/import',
      body: { path: wfFile },
      session,
      steppedUp: true,
    });
    assert.equal(imp.status, 200);
    assert.equal(imp.body.name, 'deploy-flow');
    assert.equal(imp.body.kind, 'dag');

    // Verify requires passkey step-up
    const ver = await bridge.handle({
      method: 'POST',
      pathname: '/agents/api/workflows/verify',
      body: { name: 'deploy-flow', hash: imp.body.hash },
      session,
      steppedUp: true,
    });
    assert.equal(ver.status, 200);

    // Merged catalog returns skills + workflows
    const cat = await bridge.handle({
      method: 'GET',
      pathname: '/agents/api/catalog',
      session,
      skillsList: [{ name: 'roostr', state: 'verified' }],
    });
    assert.equal(cat.status, 200);
    assert.equal(cat.body.items.length, 2);
    assert.equal(cat.body.items[1].sourceType, 'workflow:dag');

    // Launch outside allowedRoots is rejected
    const badCwd = await bridge.handle({
      method: 'POST',
      pathname: '/agents/api/workflows/launch',
      body: { workflow: 'deploy-flow', hash: imp.body.hash, cwd: outsideDir },
      session,
      steppedUp: true,
    });
    assert.equal(badCwd.status, 403);

    // First launch requires step-up, second launch of same hash does NOT
    const noGrant = await bridge.handle({
      method: 'POST',
      pathname: '/agents/api/workflows/launch',
      body: { workflow: 'deploy-flow', hash: imp.body.hash, cwd: allowedDir },
      session,
      steppedUp: false,
    });
    assert.equal(noGrant.status, 403);

    const firstLaunch = await bridge.handle({
      method: 'POST',
      pathname: '/agents/api/workflows/launch',
      body: { workflow: 'deploy-flow', hash: imp.body.hash, cwd: allowedDir },
      session,
      steppedUp: true,
    });
    assert.equal(firstLaunch.status, 200);
    assert.equal(firstLaunch.body.granted, true);

    const secondLaunch = await bridge.handle({
      method: 'POST',
      pathname: '/agents/api/workflows/launch',
      body: { workflow: 'deploy-flow', hash: imp.body.hash, cwd: allowedDir },
      session,
      steppedUp: false,
    });
    assert.equal(secondLaunch.status, 200);

    // Repo intake evaluates candidate folder & sync-index writes skills-context.json
    const candDir = path.join(allowedDir, 'candidate-skill');
    fs.mkdirSync(candDir, { recursive: true });
    fs.writeFileSync(path.join(candDir, 'SKILL.md'), '---\nname: new-helper\ndescription: Helps run roostr checks\ntags: [testing]\n---\nUse roostr.\n');
    const intake = await bridge.handle({
      method: 'POST',
      pathname: '/agents/api/workflows/intake',
      body: { path: allowedDir },
      session,
      steppedUp: true,
    });
    assert.equal(intake.status, 200);
    assert.equal(intake.body.evaluation.summary.keep, 1);

    const synced = await bridge.handle({
      method: 'POST',
      pathname: '/agents/api/workflows/sync-index',
      body: {},
      session,
    });
    assert.equal(synced.status, 200);
    assert.equal(synced.body.counts.workflows, 1);
  });
});

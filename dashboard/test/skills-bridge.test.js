'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createSkillsBridge } = require('../src/skills-bridge');

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-skills-bridge-'));
}

function writeSkill(base, name) {
  const dir = path.join(base, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Bridge test.\n---\n\nBody.\n`);
  return dir;
}

describe('skills bridge', () => {
  it('gates writes on a session and verify on a step-up', async () => {
    const base = tmp();
    const tasks = path.join(base, 'tasks.json');
    fs.writeFileSync(tasks, JSON.stringify({ version: 1, tasks: [{ id: 'task-a', title: 'A', status: 'pending' }] }));
    process.env.ROOSTR_TASKS_FILE = tasks;
    const bridge = createSkillsBridge({ roostrStateDir: base });
    const session = { sub: 'pio', label: 'Pio' };

    const denied = await bridge.handle({ method: 'GET', pathname: '/agents/api/skills' });
    assert.equal(denied.status, 401);

    const source = writeSkill(base, 'bridge-skill');
    const imported = await bridge.handle({
      method: 'POST',
      pathname: '/agents/api/skills/import',
      body: { path: source },
      session,
    });
    assert.equal(imported.status, 200);
    const hash = imported.body.hash;

    const noStep = await bridge.handle({
      method: 'POST',
      pathname: '/agents/api/skills/verify',
      body: { items: [{ name: 'bridge-skill', hash }] },
      session,
    });
    assert.equal(noStep.status, 403);

    const verified = await bridge.handle({
      method: 'POST',
      pathname: '/agents/api/skills/verify',
      body: { items: [{ name: 'bridge-skill', hash }], note: 'checked' },
      session,
      steppedUp: true,
    });
    assert.equal(verified.status, 200);

    // A compliance row reaches the library list the GUI reads.
    bridge.library.recordCompliance({
      runId: 'run-1',
      name: 'bridge-skill',
      hash,
      path: '/x/SKILL.md',
      read: false,
    });

    const list = await bridge.handle({ method: 'GET', pathname: '/agents/api/skills', session });
    const row = list.body.skills.find((s) => s.name === 'bridge-skill');
    assert.equal(row.state, 'verified');
    assert.equal(row.latest.reviewNote, 'checked');
    assert.equal(row.compliance.unread, 1);
    assert.equal(row.compliance.readRate, 0);
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('disables, trusts, attaches and dry-runs', async () => {
    const base = tmp();
    const tasks = path.join(base, 'tasks.json');
    fs.writeFileSync(tasks, JSON.stringify({ version: 1, tasks: [{ id: 'task-a', title: 'A', status: 'pending' }] }));
    process.env.ROOSTR_TASKS_FILE = tasks;
    const bridge = createSkillsBridge({ roostrStateDir: base });
    const session = { sub: 'pio', label: 'Pio' };
    const source = writeSkill(base, 'flow-skill');
    const imported = await bridge.handle({ method: 'POST', pathname: '/agents/api/skills/import', body: { path: source }, session });
    await bridge.handle({
      method: 'POST',
      pathname: '/agents/api/skills/verify',
      body: { items: [{ name: 'flow-skill', hash: imported.body.hash }] },
      session,
      steppedUp: true,
    });

    const attached = await bridge.handle({
      method: 'POST',
      pathname: '/agents/api/skills/attach',
      body: { name: 'flow-skill', taskId: 'task-a' },
      session,
    });
    assert.deepEqual(attached.body.skills, ['flow-skill']);

    const dry = await bridge.handle({
      method: 'GET',
      pathname: '/agents/api/skills/dry-run?taskId=task-a',
      session,
    });
    assert.match(dry.body.lines[0], /^Skills: read .*flow-skill.*SKILL\.md for flow-skill$/);

    const trusted = await bridge.handle({
      method: 'POST',
      pathname: '/agents/api/skills/trust',
      body: { source },
      session,
      steppedUp: true,
    });
    assert.equal(trusted.body.trusted, true);

    const noStep = await bridge.handle({
      method: 'POST',
      pathname: '/agents/api/skills/trust',
      body: { source },
      session,
    });
    assert.equal(noStep.status, 403);

    const untrust = await bridge.handle({
      method: 'POST',
      pathname: '/agents/api/skills/trust',
      body: { source, trusted: false },
      session,
    });
    assert.equal(untrust.status, 200);

    const disabled = await bridge.handle({
      method: 'POST',
      pathname: '/agents/api/skills/disable',
      body: { name: 'flow-skill' },
      session,
    });
    assert.equal(disabled.body.state, 'disabled');
    const enabled = await bridge.handle({
      method: 'POST',
      pathname: '/agents/api/skills/enable',
      body: { name: 'flow-skill' },
      session,
    });
    assert.equal(enabled.body.state, 'verified');
    fs.rmSync(base, { recursive: true, force: true });
  });

  it('scans a directory and batch imports selected skills', async () => {
    const base = tmp();
    const stateDir = path.join(base, 'state');
    const scanRoot = path.join(base, 'scan-root');
    const skillA = writeSkill(scanRoot, 'alpha-skill');
    const skillB = writeSkill(scanRoot, 'beta-skill');
    fs.mkdirSync(path.join(scanRoot, 'not-a-skill'), { recursive: true });
    fs.mkdirSync(path.join(scanRoot, '.hidden-skill'), { recursive: true });
    fs.writeFileSync(path.join(scanRoot, '.hidden-skill', 'SKILL.md'), '---\nname: hidden\ndescription: Hidden.\n---\n');

    const bridge = createSkillsBridge({ roostrStateDir: stateDir });
    const session = { label: 'pio' };

    const missing = await bridge.handle({
      method: 'POST',
      pathname: '/agents/api/skills/scan',
      body: { dir: path.join(base, 'missing-dir') },
      session,
    });
    assert.equal(missing.status, 400);

    const scanned = await bridge.handle({
      method: 'POST',
      pathname: '/agents/api/skills/scan',
      body: { dir: scanRoot },
      session,
    });
    assert.equal(scanned.status, 200);
    assert.equal(scanned.body.items.length, 2);
    assert.deepEqual(scanned.body.items.map((i) => i.name), ['alpha-skill', 'beta-skill']);
    assert.equal(scanned.body.items[0].imported, false);

    const emptyBatch = await bridge.handle({
      method: 'POST',
      pathname: '/agents/api/skills/import-batch',
      body: { paths: [] },
      session,
    });
    assert.equal(emptyBatch.status, 400);

    const batch = await bridge.handle({
      method: 'POST',
      pathname: '/agents/api/skills/import-batch',
      body: { paths: [skillA, skillB, path.join(base, 'nonexistent')] },
      session,
    });
    assert.equal(batch.status, 200);
    assert.equal(batch.body.imported.length, 2);
    assert.equal(batch.body.errors.length, 1);

    const rescan = await bridge.handle({
      method: 'POST',
      pathname: '/agents/api/skills/scan',
      body: { dir: scanRoot },
      session,
    });
    assert.equal(rescan.status, 200);
    assert.equal(rescan.body.items[0].imported, true);
    assert.equal(rescan.body.items[1].imported, true);
    fs.rmSync(base, { recursive: true, force: true });
  });
});

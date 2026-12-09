'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const crewfile = require('../src/crewfile');
const init = require('../src/init');
const tasks = require('../src/tasks');
const registry = require('../src/registry');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('crewfile.loadCrew parses top-level orchestrator', () => {
  const dir = makeTempDir('roostr-orch-crew-');
  try {
    const file = path.join(dir, '.roostr.toml');
    fs.writeFileSync(file, 'orchestrator = "lead-agent"\n\n[board]\nname = "demo"\n');
    const crew = crewfile.loadCrew(file);
    assert.equal(crew.orchestrator, 'lead-agent');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('roostr init --orchestrator writes orchestrator to .roostr.toml', () => {
  const dir = makeTempDir('roostr-orch-init-');
  const home = makeTempDir('roostr-orch-home-');
  const prevHome = process.env.ROOSTR_HOME;
  process.env.ROOSTR_HOME = home;
  try {
    const code = init.runInit(['--dir', dir, '--orchestrator', 'chief-orch', '--json']);
    assert.equal(code, 0);
    const toml = fs.readFileSync(path.join(dir, '.roostr.toml'), 'utf8');
    assert.match(toml, /^orchestrator = "chief-orch"/m);
    const crew = crewfile.loadCrew(path.join(dir, '.roostr.toml'));
    assert.equal(crew.orchestrator, 'chief-orch');
  } finally {
    if (prevHome === undefined) delete process.env.ROOSTR_HOME;
    else process.env.ROOSTR_HOME = prevHome;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('tasks.approve and tasks.dispatch inherit crew.orchestrator and register it', async () => {
  const dir = makeTempDir('roostr-orch-tasks-');
  const stateDir = makeTempDir('roostr-orch-state-');
  const prevStateDir = process.env.ROOSTR_STATE_DIR;
  process.env.ROOSTR_STATE_DIR = stateDir;
  const orchId = `auto-orch-${process.pid}`;
  try {
    fs.writeFileSync(path.join(dir, '.roostr.toml'), `orchestrator = "${orchId}"\n\n[board]\nname = "demo"\n`);
    const tasksPath = path.join(dir, 'tasks.json');
    fs.writeFileSync(tasksPath, JSON.stringify({
      version: 1,
      tasks: [
        {
          id: 't1',
          title: 'Task 1',
          kind: 'code',
          status: 'pending',
          brief: 'brief.md',
          report: 'report.md',
          owns: ['src/a.js'],
          depends_on: [],
        },
      ],
    }, null, 2));

    const stdout = { write() {} };
    const stderr = { write() {} };

    // Approval is human-only: inject the terminal and the person's answer.
    const approveCode = await tasks.approve(['--file', tasksPath], {
      cwd: dir,
      crewFile: path.join(dir, '.roostr.toml'),
      stdout: { write() {}, isTTY: true },
      stdin: { isTTY: true },
      env: {},
      ask: async () => 'y',
      stderr,
    });
    assert.equal(approveCode, 0);

    const workers = registry.listWorkers();
    const found = workers.find((w) => w.id === orchId);
    assert.ok(found);
    assert.equal(found.role, 'orchestrator');

    const dispatchCode = await tasks.dispatch(['--file', tasksPath, '--dry-run'], {
      cwd: dir,
      crewFile: path.join(dir, '.roostr.toml'),
      stdout,
      stderr,
    });
    assert.ok(dispatchCode === 0 || dispatchCode === 2);
  } finally {
    if (typeof registry.removeWorker === 'function') {
      try { registry.removeWorker(orchId); } catch {}
    }
    if (prevStateDir === undefined) delete process.env.ROOSTR_STATE_DIR;
    else process.env.ROOSTR_STATE_DIR = prevStateDir;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('skills/roostr/SKILL.md stays <= 8192 bytes with no em-dashes', () => {
  const skillPath = path.join(__dirname, '..', 'skills', 'roostr', 'SKILL.md');
  const buf = fs.readFileSync(skillPath);
  assert.ok(buf.length <= 8192, `SKILL.md is ${buf.length} bytes (limit 8192)`);
  const text = buf.toString('utf8');
  assert.equal(text.includes('\u2014'), false, 'SKILL.md must not contain em-dash');
  assert.match(text, /roostr registry register --id <name> --role orchestrator --cwd "\$PWD"/);
});

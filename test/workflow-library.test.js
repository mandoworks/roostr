'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const workflowLibrary = require('../src/workflow-library');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-wf-test-'));

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test('workflow-library: imports, verifies, diffs, and grants launch for SOP and DAG workflows', async () => {
  const dir = path.join(tmpRoot, 'lib-1');
  const lib = workflowLibrary.createWorkflowLibrary({ dir });

  // 1. SOP workflow
  const sopSrc = path.join(tmpRoot, 'sop-src');
  fs.mkdirSync(sopSrc, { recursive: true });
  fs.writeFileSync(path.join(sopSrc, 'WORKFLOW.md'), '---\nname: deploy-check\ndescription: Run pre-deploy checks\n---\n\n1. Run verify\n');
  const sopRes = await lib.importWorkflow(sopSrc, { actor: 'armando' });
  assert.equal(sopRes.workflow.name, 'deploy-check');
  assert.equal(sopRes.workflow.kind, 'sop');
  assert.equal(sopRes.revision.state, 'unverified');

  // Verify SOP
  const ver = lib.verify('deploy-check', sopRes.revision.hash, { actor: 'armando', note: 'looks good' });
  assert.equal(ver.revision.state, 'verified');

  // Launch grant lifecycle: grant -> check -> re-verify/disable revokes
  lib.grantLaunch('deploy-check', sopRes.revision.hash, 'armando');
  assert.equal(lib.hasLaunchGrant('deploy-check', sopRes.revision.hash), true);
  lib.disable('deploy-check');
  assert.equal(lib.hasLaunchGrant('deploy-check', sopRes.revision.hash), false);
  lib.enable('deploy-check');

  // 2. DAG workflow
  const dagFile = path.join(tmpRoot, 'release-dag.json');
  fs.writeFileSync(dagFile, JSON.stringify({
    name: 'release-dag',
    tasks: [
      { id: 't1', title: 'Test', depends_on: [] },
      { id: 't2', title: 'Tag', depends_on: ['t1'] },
    ],
  }));
  const dagRes = await lib.importWorkflow(dagFile, { actor: 'armando' });
  assert.equal(dagRes.workflow.name, 'release-dag');
  assert.equal(dagRes.workflow.kind, 'dag');
  assert.equal(dagRes.revision.state, 'unverified');

  const list = lib.list();
  assert.equal(list.length, 2);

  // 3. Execution log
  const execRow = lib.recordExecution({
    actor: 'armando',
    workflow: 'release-dag',
    hash: dagRes.revision.hash,
    target_host: 'ovh',
    cwd: '/home/ubuntu/workspace/roostr',
    argv: ['roostr', 'tasks'],
    exit_status: 0,
    duration_ms: 120,
  });
  assert.equal(execRow.workflow, 'release-dag');
  assert.equal(fs.statSync(lib.executionsFile()).mode & 0o777, 0o600);
});

test('workflow-library: rejects cyclic or malformed DAGs at import time', async () => {
  const dir = path.join(tmpRoot, 'lib-2');
  const lib = workflowLibrary.createWorkflowLibrary({ dir });

  const cyclicFile = path.join(tmpRoot, 'cyclic.json');
  fs.writeFileSync(cyclicFile, JSON.stringify({
    name: 'cyclic-dag',
    tasks: [
      { id: 'a', depends_on: ['b'] },
      { id: 'b', depends_on: ['a'] },
    ],
  }));
  await assert.rejects(() => lib.importWorkflow(cyclicFile), /cycle/);

  const missingDepFile = path.join(tmpRoot, 'missing-dep.json');
  fs.writeFileSync(missingDepFile, JSON.stringify({
    name: 'missing-dep',
    tasks: [{ id: 'a', depends_on: ['nope'] }],
  }));
  await assert.rejects(() => lib.importWorkflow(missingDepFile), /unknown task nope/);

  // Nothing malformed should enter the library
  assert.equal(lib.list().length, 0);
});

function capture() {
  const io = {
    out: '',
    err: '',
    stdout: { write: (s) => { io.out += s; } },
    stderr: { write: (s) => { io.err += s; } },
  };
  return io;
}

test('workflow CLI: import, queue, verify, diff, disable/enable, trust/untrust and list', async () => {
  const lib = workflowLibrary.createWorkflowLibrary({ dir: path.join(tmpRoot, 'cli-1') });
  const io = capture();
  const deps = { library: lib, stdout: io.stdout, stderr: io.stderr };

  // Empty library lists cleanly as JSON.
  assert.equal(workflowLibrary.main(['list', '--json'], deps), 0);
  assert.deepEqual(JSON.parse(io.out).workflows, []);

  // import (SOP)
  const sopSrc = path.join(tmpRoot, 'cli-sop-src');
  fs.mkdirSync(sopSrc, { recursive: true });
  fs.writeFileSync(path.join(sopSrc, 'WORKFLOW.md'), '---\nname: cli-sop\ndescription: CLI SOP\n---\n\nbody one\n');
  io.out = '';
  const code = await workflowLibrary.main(['import', sopSrc, '--actor', 'armando', '--json'], deps);
  assert.equal(code, 0, io.err);
  const imported = JSON.parse(io.out);
  assert.equal(imported.name, 'cli-sop');
  assert.equal(imported.kind, 'sop');
  assert.equal(imported.state, 'unverified');
  const firstHash = imported.hash;

  // queue shows the pending revision
  io.out = '';
  assert.equal(workflowLibrary.main(['queue', '--json'], deps), 0);
  const queued = JSON.parse(io.out).items;
  assert.equal(queued.length, 1);
  assert.equal(queued[0].hash, firstHash);

  // verify by hash
  io.out = '';
  assert.equal(workflowLibrary.main(['verify', 'cli-sop', firstHash, '--actor', 'armando', '--note', 'ok'], deps), 0);
  assert.match(io.out, /^verified cli-sop [0-9a-f]{64} by armando$/m);
  assert.equal(lib.queue().length, 0);

  // a changed SOP becomes a second unverified revision; diff reports the change
  fs.writeFileSync(path.join(sopSrc, 'WORKFLOW.md'), '---\nname: cli-sop\ndescription: CLI SOP\n---\n\nbody two\n');
  io.out = '';
  await workflowLibrary.main(['import', sopSrc, '--actor', 'armando', '--json'], deps);
  const secondHash = JSON.parse(io.out).hash;
  assert.notEqual(secondHash, firstHash);

  io.out = '';
  assert.equal(workflowLibrary.main(['diff', 'cli-sop', secondHash], deps), 0);
  assert.match(io.out, /^--- a\/cli-sop\//m);
  assert.match(io.out, /^-body one$/m);
  assert.match(io.out, /^\+body two$/m);

  // verify --all clears the pending revision
  io.out = '';
  io.err = '';
  assert.equal(workflowLibrary.main(['verify', '--all', 'cli-sop', '--actor', 'armando'], deps), 0, io.err);
  assert.match(io.out, /^verified cli-sop [0-9a-f]{64}$/m);

  // disable then enable
  io.out = '';
  assert.equal(workflowLibrary.main(['disable', 'cli-sop'], deps), 0);
  assert.match(io.out, /^cli-sop disabled$/m);
  io.out = '';
  assert.equal(workflowLibrary.main(['enable', 'cli-sop'], deps), 0);
  assert.match(io.out, /^cli-sop verified$/m);

  // trust then untrust the source
  io.out = '';
  assert.equal(workflowLibrary.main(['trust', sopSrc], deps), 0);
  assert.match(io.out, /trusted$/m);
  io.out = '';
  assert.equal(workflowLibrary.main(['untrust', sopSrc], deps), 0);
  assert.match(io.out, /untrusted$/m);

  // human list renders the workflow
  io.out = '';
  assert.equal(workflowLibrary.main(['list'], deps), 0);
  assert.match(io.out, /cli-sop/);

  // unknown subcommand is a usage error
  io.out = '';
  io.err = '';
  assert.equal(workflowLibrary.main(['bogus'], deps), 2);
  assert.match(io.err, /unknown subcommand bogus/);
});

test('workflow CLI: import reports a DAG kind and a bad path exits non-zero', async () => {
  const lib = workflowLibrary.createWorkflowLibrary({ dir: path.join(tmpRoot, 'cli-2') });
  const io = capture();
  const deps = { library: lib, stdout: io.stdout, stderr: io.stderr };

  const dagFile = path.join(tmpRoot, 'cli-dag.json');
  fs.writeFileSync(dagFile, JSON.stringify({ name: 'cli-dag', tasks: [{ id: 't1', depends_on: [] }] }));
  const code = await workflowLibrary.main(['import', dagFile, '--actor', 'armando'], deps);
  assert.equal(code, 0, io.err);
  assert.match(io.out, /^cli-dag [0-9a-f]{64} dag unverified$/m);

  // A missing path is an error on stderr with a non-zero exit.
  io.out = '';
  io.err = '';
  const bad = await workflowLibrary.main(['import', path.join(tmpRoot, 'nope-does-not-exist')], deps);
  assert.equal(bad, 1);
  assert.match(io.err, /roostr workflows:/);
});

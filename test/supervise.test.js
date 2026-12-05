'use strict';
// Direct tests for the detached-worker exit supervisor. The runner spawns
// src/supervise.js instead of the worker, so the wrapper has to forward two
// shutdown signals and leave the real exit code next to the log.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const supervisePath = path.join(__dirname, '..', 'src', 'supervise.js');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-supervise-'));
let sequence = 0;

test.after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function exitPathFor(label) {
  sequence += 1;
  return path.join(tmpRoot, `${label}-${sequence}.exit`);
}

function runNode(args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: options.env || process.env,
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code, signal) => resolve({ code, signal, stderr }));
    if (options.onSpawn) options.onSpawn(child);
  });
}

function runSupervised(exitPath, bin, args = [], options = {}) {
  return runNode([supervisePath, '--exit', exitPath, '--', bin, ...args], options);
}

function readExitCode(file) {
  return fs.readFileSync(file, 'utf8');
}

async function waitFor(check, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('timed out waiting for a condition');
}

test('supervise: a clean child exit is recorded and returned', async () => {
  const exitPath = exitPathFor('success');
  const out = await runSupervised(exitPath, process.execPath, ['-e', 'process.exit(0)']);

  assert.equal(out.code, 0, out.stderr);
  assert.equal(readExitCode(exitPath), '0\n');
  assert.equal(fs.statSync(exitPath).mode & 0o777, 0o600);
});

test('supervise: a failing child exit passes through unchanged', async () => {
  const exitPath = exitPathFor('failure');
  const out = await runSupervised(exitPath, process.execPath, ['-e', 'process.exit(7)']);

  assert.equal(out.code, 7, out.stderr);
  assert.equal(readExitCode(exitPath), '7\n');
});

test('supervise: a signal death maps to 128 plus the signal number', async () => {
  const cases = [
    ['SIGTERM', 143],
    ['SIGINT', 130],
    ['SIGHUP', 129],
  ];

  for (const [signal, expected] of cases) {
    const exitPath = exitPathFor(`signal-${signal}`);
    const out = await runSupervised(
      exitPath,
      process.execPath,
      ['-e', `process.kill(process.pid, '${signal}')`]
    );

    assert.equal(out.code, expected, `${signal}: ${out.stderr}`);
    assert.equal(readExitCode(exitPath), `${expected}\n`, signal);
  }
});

test('supervise: forwards SIGTERM to the real worker and records 143', async () => {
  const exitPath = exitPathFor('forward');
  const pidFile = path.join(tmpRoot, 'worker.pid');
  const worker = [
    "require('node:fs').writeFileSync(process.env.WORKER_PID_FILE, String(process.pid));",
    'setInterval(() => {}, 1000);',
  ].join('\n');

  let wrapper = null;
  try {
    const running = runSupervised(exitPath, process.execPath, ['-e', worker], {
      env: { ...process.env, WORKER_PID_FILE: pidFile },
      onSpawn: (child) => { wrapper = child; },
    });

    await waitFor(() => fs.existsSync(pidFile));
    const workerPid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.ok(Number.isInteger(workerPid) && workerPid > 0);
    assert.ok(wrapper && wrapper.pid > 0);

    wrapper.kill('SIGTERM');
    const out = await running;

    assert.equal(out.code, 143, out.stderr);
    assert.equal(readExitCode(exitPath), '143\n');
  } finally {
    if (wrapper && wrapper.exitCode === null) wrapper.kill('SIGKILL');
  }
});

test('supervise: missing arguments prints usage and exits 2', async () => {
  const out = await runNode([supervisePath]);

  assert.equal(out.code, 2);
  assert.match(out.stderr, /usage: node supervise\.js --exit <file> -- <bin> \[args\.\.\.\]/);
});

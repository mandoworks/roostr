'use strict';
// Preload test isolation bootstrap (--import ./test/helpers/isolate.js).
// Zero external dependencies (Node.js builtins only).
// Ensures tests never read from or write to real user state under ~/.roostr/.

const fs = require('fs');
const os = require('os');
const path = require('path');

const rawTmp = os.tmpdir();
let realTmp = rawTmp;
try {
  realTmp = fs.realpathSync(rawTmp);
} catch {
  // Keep raw os.tmpdir() if realpath fails.
}

function isInsideTmp(target) {
  if (!target) return false;
  const resolved = path.resolve(target);
  return (
    resolved === rawTmp ||
    resolved.startsWith(rawTmp + path.sep) ||
    resolved === realTmp ||
    resolved.startsWith(realTmp + path.sep)
  );
}

const tmpDir = fs.mkdtempSync(path.join(rawTmp, 'roostr-test-'));

if (!isInsideTmp(process.env.HOME)) {
  process.env.HOME = tmpDir;
}

const defaults = {
  ROOSTR_HOME: path.join(tmpDir, '.roostr'),
  ROOSTR_STATE_DIR: path.join(tmpDir, 'state'),
  ROOSTR_LEDGER: path.join(tmpDir, 'orchestration.jsonl'),
  ROOSTR_SUMMARY: path.join(tmpDir, 'summary.json'),
  ROOSTR_CONFIG: path.join(tmpDir, 'config.json'),
  ROOSTR_REGISTRY: path.join(tmpDir, 'registry.json'),
  ROOSTR_MODELS: path.join(tmpDir, 'models.json'),
};

// Only override state env vars if they are already set outside os.tmpdir();
// leaving unset vars unset preserves test-local CREW_BOARD_* and ROOSTR_STATE_DIR overrides,
// while HOME=tmpDir isolates all default path resolution.
for (const [key, fallback] of Object.entries(defaults)) {
  if (process.env[key] && !isInsideTmp(process.env[key])) {
    process.env[key] = fallback;
  }
}

// A suite run by a worker inherits its markers, which would make every
// human-only command refuse. Tests of the refusal set them explicitly.
delete process.env.ROOSTR_WORKER;
delete process.env.ROOSTR_RUN_ID;

// Tests must not depend on how busy the machine running them is. The capacity
// gate has its own tests, which pass an explicit env and host sample.
if (process.env.ROOSTR_GOVERNOR === undefined) process.env.ROOSTR_GOVERNOR = 'off';

process.on('exit', () => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup on exit.
  }
});

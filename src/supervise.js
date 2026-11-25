'use strict';
// Exit-code supervisor for detached workers.
//
// The parent process cannot waitpid a child it already released, so the runner
// starts this tiny wrapper instead. It runs the real worker, forwards the two
// shutdown signals, and writes the exit code next to the log before it exits.
// `process.title` is set to the worker's command so `ps` and the governor's
// pid+command match still see the worker, not the wrapper.

const fs = require('node:fs');
const { spawn } = require('node:child_process');

const argv = process.argv.slice(2);
const sep = argv.indexOf('--');
const exitAt = argv.indexOf('--exit');
if (sep === -1 || exitAt === -1 || !argv[exitAt + 1] || sep <= exitAt) {
  process.stderr.write('usage: node supervise.js --exit <file> -- <bin> [args...]\n');
  process.exit(2);
}

const exitFile = argv[exitAt + 1];
const bin = argv[sep + 1];
const args = argv.slice(sep + 2);
if (!bin) {
  process.stderr.write('supervise: no command\n');
  process.exit(2);
}

const shown = [bin, ...args].join(' ');
try {
  process.title = shown;
} catch {
  // Some platforms ignore it; command matching then falls back to the record.
}

const SIGNALS = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };

function finish(code, signal) {
  const value = Number.isInteger(code) ? code : (SIGNALS[signal] || 128);
  try {
    fs.writeFileSync(exitFile, `${value}\n`, { mode: 0o600 });
  } catch {
    // The runner treats a missing file as "still unknown", never a crash.
  }
  process.exit(value);
}

const child = spawn(bin, args, { stdio: 'inherit' });
child.on('error', () => finish(1));
child.on('exit', (code, signal) => finish(code, signal));

for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => {
    try {
      child.kill(sig);
    } catch {
      // Already gone.
    }
  });
}

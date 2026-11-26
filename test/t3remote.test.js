'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const t3remote = require('../src/t3remote');
const t3 = require('../src/t3');
const runner = require('../src/runner');
const tasks = require('../src/tasks');
const config = require('../src/config');

const HOST_ENV = 'ROOSTR_T3_REMOTE_HOST';
const MAP_ENV = 'ROOSTR_T3_REMOTE_MAP';

function tempDir(prefix = 'roostr-t3remote-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function io() {
  let out = '';
  let err = '';
  return {
    stdout: { write: (s) => { out += s; } },
    stderr: { write: (s) => { err += s; } },
    get out() { return out; },
    get err() { return err; },
  };
}

// A fake execFile that records argv and answers from the responder.
function fakeExec(responder = () => ({})) {
  const calls = [];
  const fn = (bin, args, options, cb) => {
    calls.push({ bin, args, options });
    const answer = responder(bin, args) || {};
    cb(answer.error || null, answer.stdout || '', answer.stderr || '');
  };
  fn.calls = calls;
  return fn;
}

function fakeSpawn(captured) {
  return (bin, args, options) => {
    captured.push({ bin, args, options });
    return { pid: 4242, on() {}, unref() {} };
  };
}

// The dispatch gate uses a promise-shaped execFile, not the callback form.
function fakeCmd() {
  const calls = [];
  const fn = async (file, args, options) => {
    calls.push({ file, args, options });
    return { code: 0, stdout: '', stderr: '', error: null };
  };
  fn.calls = calls;
  return fn;
}

function remoteSettings(extra = {}) {
  return {
    sshHost: 'mac',
    cwdMap: { '/tmp/local-repo': '/mnt/mac/repo' },
    connectTimeoutMs: 2000,
    ...extra,
  };
}

function withEnv(fn) {
  const prevHost = process.env[HOST_ENV];
  const prevMap = process.env[MAP_ENV];
  delete process.env[HOST_ENV];
  delete process.env[MAP_ENV];
  t3remote.resetProbe();
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      if (prevHost === undefined) delete process.env[HOST_ENV];
      else process.env[HOST_ENV] = prevHost;
      if (prevMap === undefined) delete process.env[MAP_ENV];
      else process.env[MAP_ENV] = prevMap;
      t3remote.resetProbe();
    });
}

test('settings: env overrides the stored host and map', () => withEnv(() => {
  process.env[HOST_ENV] = 'mando@mac';
  process.env[MAP_ENV] = '/tmp/a=/mnt/a,/tmp/b=/mnt/b';
  const s = t3remote.settings({
    t3Remote: { sshHost: 'other', cwdMap: { '/tmp/c': '/mnt/c' }, connectTimeoutMs: 500 },
  });
  assert.equal(s.sshHost, 'mando@mac');
  assert.deepEqual(s.cwdMap, { '/tmp/a': '/mnt/a', '/tmp/b': '/mnt/b' });
  assert.equal(s.connectTimeoutMs, 500);
}));

test('config: t3Remote normalizes, ignores a bad host and warns on a bad pair', () => {
  const { config: c, warnings } = config.normalize({
    t3Remote: { sshHost: 'bad host', cwdMap: ['/tmp/a=/mnt/a', 'nope'], connectTimeoutMs: 50 },
  });
  assert.deepEqual(c.t3Remote.cwdMap, { '/tmp/a': '/mnt/a' });
  assert.equal(c.t3Remote.connectTimeoutMs, 2000);
  assert.ok(warnings.some((w) => /sshHost/.test(w)));
  assert.ok(warnings.some((w) => /not local=remote/.test(w)));
});

test('mapCwd: longest mapped prefix wins and an unmapped path is unchanged', () => {
  const settings = remoteSettings({
    cwdMap: { '/tmp/local-repo': '/mnt/mac/repo', '/tmp/local-repo/pkg': '/mnt/mac/repo/pkg' },
  });
  assert.equal(t3remote.mapCwd('/tmp/local-repo/pkg/a', settings), '/mnt/mac/repo/pkg/a');
  assert.equal(t3remote.mapCwd('/tmp/local-repo/other', settings), '/mnt/mac/repo/other');
  assert.equal(t3remote.mapCwd('/opt/elsewhere', settings), '/opt/elsewhere');
});

test('mapPath: maps an absolute path, keeps a relative one and refuses an unmapped absolute path', () => {
  const settings = remoteSettings();
  assert.equal(t3remote.mapPath('/tmp/local-repo/pkg/a', settings), '/mnt/mac/repo/pkg/a');
  // A brief or report is worktree-relative; it is already the Mac's view.
  assert.equal(t3remote.mapPath('docs/brief.md', settings), 'docs/brief.md');
  // Non-strict leaves an unmapped path alone, as mapCwd does.
  assert.equal(t3remote.mapPath('/opt/elsewhere', settings), '/opt/elsewhere');
  assert.throws(
    () => t3remote.mapPath('/opt/elsewhere', settings, { strict: true }),
    /no cwdMap entry covers \/opt\/elsewhere/,
  );
});

test('remote argv: ssh prefix, BatchMode and the mapped cwd', () => {
  const built = runner.buildRunnerCommand('t3', {
    cwd: '/tmp/local-repo/pkg',
    task: 'do it',
    id: 'mac-1',
    t3Provider: 'claude',
    placement: 'mac',
    remote: remoteSettings(),
  });
  assert.equal(built.bin, 'ssh');
  assert.deepEqual(built.args.slice(0, 10), [
    '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ConnectTimeout=2', 'mac',
    'thread', 'start', '/mnt/mac/repo/pkg',
  ]);
  assert.match(built.args.join(' '), /--wait --json/);
});

test('remote resume: a stored thread is a send through ssh', () => {
  const built = runner.buildRunnerCommand('t3', {
    cwd: '/tmp/local-repo',
    task: 'decision',
    id: 'mac-1',
    session: 'th-9',
    t3Provider: 'claude',
    placement: 'mac',
    remote: remoteSettings(),
  });
  assert.equal(built.bin, 'ssh');
  assert.deepEqual(built.args.slice(7, 12), ['thread', 'send', 'th-9', 'decision', '--wait']);
});

test('local t3 is untouched by a mac build', () => {
  const prev = process.env.T3_BIN_PATH;
  process.env.T3_BIN_PATH = '/opt/t3';
  try {
    const built = runner.buildRunnerCommand('t3', {
      cwd: '/tmp/local-repo', task: 't', t3Provider: 'p', placement: 'ovh',
    });
    assert.equal(built.bin, '/opt/t3');
    assert.equal(built.args[0], 'thread');
    assert.equal(built.args.includes('BatchMode=yes'), false);
  } finally {
    if (prev === undefined) delete process.env.T3_BIN_PATH;
    else process.env.T3_BIN_PATH = prev;
  }
});

test('buildRunnerCommand: a mac t3 without a host fails clearly', () => {
  assert.throws(
    () => runner.buildRunnerCommand('t3', { cwd: '/tmp', task: 't', placement: 'mac', remote: { sshHost: '' } }),
    /needs sshHost/,
  );
});

test('probe: caches true and false for 30 seconds and reset clears it', () => withEnv(async () => {
  const ok = fakeExec();
  assert.equal(await t3remote.probe({ t3Remote: remoteSettings(), execFile: ok }), true);
  assert.equal(await t3remote.probe({ t3Remote: remoteSettings(), execFile: ok }), true);
  assert.equal(ok.calls.length, 1);
  assert.deepEqual(ok.calls[0].args.slice(0, 8), ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=2', 'mac', 'true']);

  t3remote.resetProbe();
  const off = fakeExec(() => ({ error: Object.assign(new Error('failed'), { code: 255 }), stderr: 'Connection timed out' }));
  assert.equal(await t3remote.probe({ t3Remote: remoteSettings(), execFile: off }), false);
  // The negative answer is cached too.
  assert.equal(await t3remote.probe({ t3Remote: remoteSettings(), execFile: off }), false);
  assert.equal(off.calls.length, 1);
}));

test('probe: no host is offline and a host change is not served from cache', () => withEnv(async () => {
  const exec = fakeExec();
  assert.equal(await t3remote.probe({ t3Remote: { sshHost: '' }, execFile: exec }), false);
  assert.equal(exec.calls.length, 0);
  await t3remote.probe({ t3Remote: remoteSettings(), execFile: exec });
  await t3remote.probe({ t3Remote: remoteSettings({ sshHost: 'other' }), execFile: exec });
  assert.equal(exec.calls.length, 2);
}));

test('preflight: the remote stderr line is surfaced verbatim', () => withEnv(async () => {
  const exec = fakeExec(() => ({
    error: Object.assign(new Error('exit 255'), { code: 255 }),
    stderr: 'Permission denied (publickey).',
  }));
  const out = await t3remote.preflight({ t3Remote: remoteSettings(), execFile: exec });
  assert.equal(out.ok, false);
  assert.equal(out.stderr, 'Permission denied (publickey).');
  assert.deepEqual(exec.calls[0].args.slice(-2), ['t3', '--version']);
}));

test('runner main: a mac t3 without a host fails before spawning', () => withEnv(async () => {
  const streams = io();
  const code = await runner.main(
    ['--kind', 't3', '--task', 't', '--t3-provider', 'p', '--placement', 'mac'],
    { ...streams, t3Remote: { sshHost: '' } },
  );
  assert.equal(code, 2);
  assert.match(streams.err, /needs sshHost/);
  assert.equal(streams.out, '');
}));

test('runner main: an offline Mac reports the connect error', () => withEnv(async () => {
  const streams = io();
  const exec = fakeExec(() => ({
    error: Object.assign(new Error('timed out'), { code: 255 }),
    stderr: 'ssh: connect to host mac port 22: Operation timed out',
  }));
  const code = await runner.main(
    ['--kind', 't3', '--task', 't', '--t3-provider', 'p', '--placement', 'mac'],
    { ...streams, t3Remote: remoteSettings(), execFile: exec },
  );
  assert.equal(code, 2);
  assert.match(streams.err, /mac offline: ssh: connect to host mac/);
}));

test('runner main: a remote provider error surfaces the remote stderr', () => withEnv(async () => {
  const streams = io();
  const exec = fakeExec((bin, args) => {
    if (args[args.length - 1] === 'true') return {};
    return {
      error: Object.assign(new Error('exit 2'), { code: 2 }),
      stderr: 'Provider instance "claude" is disabled for project demo',
    };
  });
  const code = await runner.main(
    ['--kind', 't3', '--task', 't', '--t3-provider', 'p', '--placement', 'mac'],
    { ...streams, t3Remote: remoteSettings(), execFile: exec },
  );
  assert.equal(code, 2);
  assert.match(streams.err, /Provider instance "claude" is disabled/);
}));

test('t3 remote lookups: list and show go through ssh with the mapped cwd', () => withEnv(async () => {
  const exec = fakeExec((bin, args) => {
    if (args.includes('list')) return { stdout: JSON.stringify({ threads: [{ threadId: 'th-1', title: 'mac-1', link: 'l' }] }) };
    if (args.includes('show')) return { stdout: JSON.stringify({ thread: { threadId: 'th-1', status: 'done', link: 'l' } }) };
    return {};
  });
  const remote = remoteSettings();
  const found = await t3.findThreadByTitle('mac-1', {
    cwd: '/tmp/local-repo/pkg', remote, execFile: exec,
  });
  assert.equal(found.id, 'th-1');
  assert.equal(exec.calls[0].bin, 'ssh');
  assert.equal(exec.calls[0].args[6], 'mac');
  assert.equal(exec.calls[0].args[10], '/mnt/mac/repo/pkg');

  const st = await t3.threadStatus('th-1', { remote, execFile: exec });
  assert.equal(st.status, 'done');
  assert.equal(exec.calls[1].args.slice(7, 10).join(' '), 'thread show th-1');
}));

test('spawnHeadless: records the remote host and mapped cwd, worker pid is ssh', () => withEnv(async () => {
  const root = tempDir();
  const state = path.join(root, 'state');
  fs.mkdirSync(state, { recursive: true });
  const prevState = process.env.ROOSTR_STATE_DIR;
  process.env.ROOSTR_STATE_DIR = state;
  const captured = [];
  try {
    const exec = fakeExec((bin, args) => {
      if (args.includes('list')) return { stdout: JSON.stringify({ threads: [{ threadId: 'th-1', title: 'mac-1' }] }) };
      return {};
    });
    const r = await runner.spawnHeadless({
      kind: 't3',
      task: 'do it',
      id: 'mac-1',
      t3Provider: 'claude',
      placement: 'mac',
      placementReason: 'needs macOS',
      cwd: '/tmp/local-repo/pkg',
      remote: remoteSettings(),
    }, {
      spawn: fakeSpawn(captured),
      execFile: exec,
      samplePidRssKb: async () => null,
    });
    assert.equal(r.error, undefined, r.error);
    assert.equal(captured.length, 1);
    assert.equal(captured[0].args[4], 'ssh');
    assert.equal(captured[0].options.cwd, '/tmp/local-repo/pkg');
    // The launch payload carries the Mac cwd; the local checkout path stays local.
    const payload = captured[0].args.join(' ');
    assert.match(payload, /thread start \/mnt\/mac\/repo\/pkg/);
    assert.equal(payload.includes('/tmp/local-repo'), false);
    const entry = JSON.parse(fs.readFileSync(path.join(state, 'registry.json'), 'utf8'))
      .workers.find((w) => w.id === 'mac-1');
    assert.equal(entry.host, 'mac');
    assert.equal(entry.remoteHost, 'mac');
    assert.equal(entry.cwd, '/mnt/mac/repo/pkg');
    assert.equal(entry.localCwd, '/tmp/local-repo/pkg');
    assert.equal(entry.session, 'th-1');
    assert.match(entry.command, /^ssh /);
  } finally {
    if (prevState === undefined) delete process.env.ROOSTR_STATE_DIR;
    else process.env.ROOSTR_STATE_DIR = prevState;
    fs.rmSync(root, { recursive: true, force: true });
  }
}));

function writeTaskFile(dir, task) {
  const file = path.join(dir, 'tasks.json');
  const raw = { version: 1, tasks: [task] };
  raw.approval = { approved: true, hash: tasks.planHash(raw) };
  fs.writeFileSync(file, JSON.stringify(raw));
  return file;
}

test('tasks: a mac task with no host fails, it does not fall back to OVH', () => withEnv(async () => {
  const dir = tempDir();
  try {
    const file = writeTaskFile(dir, {
      id: 'mac-doc', title: 'mac doc', kind: 'docs', brief: 'b.md', report: 'r.md',
      placement: 'mac', tool: 't3', status: 'pending',
    });
    const streams = io();
    const git = fakeCmd();
    const code = await tasks.dispatch(['--file', file, '--root', path.join(dir, 'wt')], {
      ...streams,
      ledgerFile: path.join(dir, 'ledger.jsonl'),
      config: config.defaultConfig(),
      t3Remote: { settings: () => ({ sshHost: '', cwdMap: {}, connectTimeoutMs: 2000 }), probe: async () => true },
      execFile: git,
      spawnHeadless: async () => { throw new Error('spawn should not run'); },
    });
    assert.equal(code, 1);
    assert.deepEqual(git.calls, []);
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(doc.tasks[0].status, 'pending');
    assert.match(streams.out, /failed mac-doc: mac task needs an sshHost/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}));

test('tasks: an offline Mac queues the task pending with a reason', () => withEnv(async () => {
  const dir = tempDir();
  try {
    const file = writeTaskFile(dir, {
      id: 'mac-doc', title: 'mac doc', kind: 'docs', brief: 'b.md', report: 'r.md',
      placement: 'mac', tool: 't3', status: 'pending',
    });
    const streams = io();
    const git = fakeCmd();
    let spawned = 0;
    const code = await tasks.dispatch(['--file', file, '--root', path.join(dir, 'wt'), '--json'], {
      ...streams,
      ledgerFile: path.join(dir, 'ledger.jsonl'),
      config: config.defaultConfig(),
      t3Remote: { settings: () => remoteSettings(), probe: async () => false },
      execFile: git,
      spawnHeadless: async () => { spawned += 1; return { id: 'mac-doc', pid: 1 }; },
    });
    assert.equal(code, 0);
    assert.equal(spawned, 0);
    assert.deepEqual(git.calls, []);
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(doc.tasks[0].status, 'pending');
    const out = JSON.parse(streams.out);
    assert.equal(out.queued, 1);
    assert.equal(out.results[0].action, 'queued');
    assert.equal(out.results[0].reason, 'mac offline');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}));

test('tasks: an online Mac dispatches normally with the mac placement', () => withEnv(async () => {
  const dir = tempDir();
  try {
    const file = writeTaskFile(dir, {
      id: 'mac-doc', title: 'mac doc', kind: 'docs', brief: 'b.md', report: 'r.md',
      placement: 'mac', tool: 't3', status: 'pending',
    });
    const streams = io();
    const git = fakeCmd();
    const spawned = [];
    const code = await tasks.dispatch(['--file', file, '--root', '/tmp/local-repo/wt'], {
      ...streams,
      ledgerFile: path.join(dir, 'ledger.jsonl'),
      config: config.defaultConfig(),
      t3Remote: { settings: () => remoteSettings(), probe: async () => true },
      execFile: git,
      spawnHeadless: async (opts) => { spawned.push(opts); return { id: 'mac-doc', pid: 7 }; },
    });
    assert.equal(code, 0);
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].placement, 'mac');
    assert.equal(spawned[0].placementReason, 'task is mac-marked');
    assert.equal(spawned[0].remote.sshHost, 'mac');
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(doc.tasks[0].status, 'working');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}));

test('buildTaskPrompt: a mac mapper rewrites the worktree, brief, report and every skill', () => {
  const settings = remoteSettings();
  const mapPath = (p) => t3remote.mapPath(p, settings, { strict: true });
  const task = {
    title: 'mac doc',
    brief: '/tmp/local-repo/docs/brief.md',
    report: '/tmp/local-repo/docs/report.md',
  };
  const skills = [
    { name: 'aaa', path: '/tmp/local-repo/skills/aaa/SKILL.md' },
    { name: 'bbb', path: '/tmp/local-repo/skills/bbb/SKILL.md' },
  ];
  const prompt = tasks.buildTaskPrompt(task, '/tmp/local-repo/wt/mac-doc', skills, { mapPath });
  assert.match(prompt, /You are in \/mnt\/mac\/repo\/wt\/mac-doc\./);
  assert.match(prompt, /Read and follow \/mnt\/mac\/repo\/docs\/brief\.md\./);
  assert.match(prompt, /Write the report to \/mnt\/mac\/repo\/docs\/report\.md\./);
  assert.match(prompt, /Skills: read \/mnt\/mac\/repo\/skills\/aaa\/SKILL\.md for aaa/);
  assert.match(prompt, /Skills: read \/mnt\/mac\/repo\/skills\/bbb\/SKILL\.md for bbb/);
  assert.equal(prompt.includes('/tmp/local-repo'), false);
});

test('tasks: a mac dispatch maps the worktree, brief, report and skill pointers', () => withEnv(async () => {
  const dir = tempDir();
  try {
    const index = {
      skills: [
        { name: 'aaa', dir: '/tmp/local-repo/skills/aaa', root: '/tmp/local-repo/skills', bytes: 1 },
        { name: 'bbb', dir: '/tmp/local-repo/skills/bbb', root: '/tmp/local-repo/skills', bytes: 1 },
      ],
    };
    const file = writeTaskFile(dir, {
      id: 'mac-doc', title: 'mac doc', kind: 'docs',
      brief: '/tmp/local-repo/docs/b.md', report: '/tmp/local-repo/docs/r.md',
      placement: 'mac', tool: 't3', status: 'pending', skills: ['aaa', 'bbb'],
    });
    const streams = io();
    const spawned = [];
    const code = await tasks.dispatch(['--file', file, '--root', '/tmp/local-repo/wt'], {
      ...streams,
      ledgerFile: path.join(dir, 'ledger.jsonl'),
      config: config.defaultConfig(),
      skillsIndex: index,
      t3Remote: { settings: () => remoteSettings(), probe: async () => true },
      execFile: fakeCmd(),
      spawnHeadless: async (opts) => { spawned.push(opts); return { id: 'mac-doc', pid: 7 }; },
    });
    assert.equal(code, 0, streams.err);
    assert.equal(spawned.length, 1);
    const opts = spawned[0];
    // The local worktree is still the spawn cwd; the prompt carries Mac paths.
    assert.equal(opts.cwd, '/tmp/local-repo/wt/mac-doc');
    assert.match(opts.task, /You are in \/mnt\/mac\/repo\/wt\/mac-doc\./);
    assert.match(opts.task, /Read and follow \/mnt\/mac\/repo\/docs\/b\.md\./);
    assert.match(opts.task, /Write the report to \/mnt\/mac\/repo\/docs\/r\.md\./);
    assert.match(opts.task, /Skills: read \/mnt\/mac\/repo\/skills\/aaa\/SKILL\.md for aaa/);
    assert.match(opts.task, /Skills: read \/mnt\/mac\/repo\/skills\/bbb\/SKILL\.md for bbb/);
    assert.equal(opts.task.includes('/tmp/local-repo'), false);
    assert.deepEqual(opts.skills.map((s) => s.path), [
      '/mnt/mac/repo/skills/aaa/SKILL.md',
      '/mnt/mac/repo/skills/bbb/SKILL.md',
    ]);
    assert.match(streams.out, /dispatched mac-doc -> \/mnt\/mac\/repo\/wt\/mac-doc/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}));

test('tasks: a mac path outside cwdMap is refused before any worktree or launch', () => withEnv(async () => {
  const dir = tempDir();
  try {
    const file = writeTaskFile(dir, {
      id: 'mac-doc', title: 'mac doc', kind: 'docs',
      brief: '/opt/elsewhere/b.md', report: 'r.md',
      placement: 'mac', tool: 't3', status: 'pending',
    });
    const streams = io();
    const git = fakeCmd();
    let spawned = 0;
    const code = await tasks.dispatch(['--file', file, '--root', '/tmp/local-repo/wt'], {
      ...streams,
      ledgerFile: path.join(dir, 'ledger.jsonl'),
      config: config.defaultConfig(),
      t3Remote: { settings: () => remoteSettings(), probe: async () => true },
      execFile: git,
      spawnHeadless: async () => { spawned += 1; return { id: 'mac-doc', pid: 1 }; },
    });
    assert.equal(code, 1);
    assert.equal(spawned, 0);
    assert.deepEqual(git.calls, []);
    assert.match(streams.out, /failed mac-doc: no cwdMap entry covers \/opt\/elsewhere/);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).tasks[0].status, 'pending');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}));

test('tasks: no local checkout path reaches the ssh launch payload', () => withEnv(async () => {
  const dir = tempDir();
  const state = path.join(dir, 'state');
  fs.mkdirSync(state, { recursive: true });
  const prevState = process.env.ROOSTR_STATE_DIR;
  process.env.ROOSTR_STATE_DIR = state;
  try {
    const file = writeTaskFile(dir, {
      id: 'mac-doc', title: 'mac doc', kind: 'docs',
      brief: '/tmp/local-repo/docs/b.md', report: '/tmp/local-repo/docs/r.md',
      placement: 'mac', tool: 't3', status: 'pending',
    });
    const captured = [];
    const exec = fakeExec((bin, args) => {
      if (args.includes('list')) return { stdout: JSON.stringify({ threads: [{ threadId: 'th-1', title: 'mac-doc' }] }) };
      return {};
    });
    const code = await tasks.dispatch(['--file', file, '--root', '/tmp/local-repo/wt'], {
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      ledgerFile: path.join(dir, 'ledger.jsonl'),
      config: config.defaultConfig(),
      t3Remote: { settings: () => remoteSettings(), probe: async () => true },
      execFile: fakeCmd(),
      spawnHeadless: (opts) => runner.spawnHeadless(opts, {
        spawn: fakeSpawn(captured),
        execFile: exec,
        samplePidRssKb: async () => null,
      }),
    });
    assert.equal(code, 0);
    assert.equal(captured.length, 1);
    const payload = captured[0].args.join(' ');
    assert.equal(payload.includes('/tmp/local-repo'), false);
    assert.match(payload, /\/mnt\/mac\/repo\/wt\/mac-doc/);
    const entry = JSON.parse(fs.readFileSync(path.join(state, 'registry.json'), 'utf8'))
      .workers.find((w) => w.id === 'mac-doc');
    // The row keeps the Mac path and remembers the local one separately.
    assert.equal(entry.cwd, '/mnt/mac/repo/wt/mac-doc');
    assert.equal(entry.localCwd, '/tmp/local-repo/wt/mac-doc');
  } finally {
    if (prevState === undefined) delete process.env.ROOSTR_STATE_DIR;
    else process.env.ROOSTR_STATE_DIR = prevState;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}));

test('spawnHeadless: an unmapped mac cwd is refused before the ssh process starts', () => withEnv(async () => {
  const captured = [];
  const r = await runner.spawnHeadless({
    kind: 't3',
    task: 'do it',
    id: 'mac-1',
    t3Provider: 'claude',
    placement: 'mac',
    placementReason: 'needs macOS',
    cwd: '/opt/elsewhere/repo',
    remote: remoteSettings(),
  }, { spawn: fakeSpawn(captured), execFile: fakeExec(), samplePidRssKb: async () => null });
  assert.match(r.error, /no cwdMap entry covers \/opt\/elsewhere\/repo/);
  assert.equal(captured.length, 0);
}));

test('tasks: placement validates and host is an alias', () => {
  const out = tasks.validate({
    tasks: [
      { id: 'a', title: 'x', kind: 'docs', brief: 'b', report: 'r', placement: 'mac' },
      { id: 'b', title: 'x', kind: 'docs', brief: 'b', report: 'r', host: 'mac' },
      { id: 'c', title: 'x', kind: 'docs', brief: 'b', report: 'r', placement: 'lunar' },
    ],
  });
  assert.equal(out.tasks[0].placement, 'mac');
  assert.equal(out.tasks[1].placement, 'mac');
  assert.ok(out.errors.some((e) => /placement must be ovh or mac/.test(e)));
});

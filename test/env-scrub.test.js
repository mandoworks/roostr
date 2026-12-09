'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const runner = require('../src/runner');
const config = require('../src/config');
const capabilities = require('../src/tools/capabilities');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'roostr-env-scrub-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

// Run `fn` with these variables in the parent env and an isolated state dir.
async function withEnv(vars, fn) {
  const all = {
    ROOSTR_STATE_DIR: fs.mkdtempSync(path.join(root, 'state-')),
    ROOSTR_CONFIG: path.join(fs.mkdtempSync(path.join(root, 'config-')), 'config.json'),
    ...vars,
  };
  const prev = Object.fromEntries(Object.keys(all).map((k) => [k, process.env[k]]));
  Object.assign(process.env, all);
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function envFor(kind) {
  let env = null;
  const r = await runner.spawnHeadless({
    kind,
    task: 't',
    cwd: root,
    ungoverned: true,
    ...(kind === 'custom' ? { bin: 'node', args: [] } : {}),
    ...(kind === 't3' ? { session: 'thread-1' } : {}),
    ...(kind === 'dsh' ? { dshKey: 'dsh-key', dshDir: path.join(root, 'dsh'), gitCommonDir: root } : {}),
  }, {
    spawn: (bin, args, opts) => {
      env = opts.env;
      return { pid: 4321, on: () => {}, unref: () => {} };
    },
    samplePidRssKb: async () => null,
  });
  assert.equal(r.error, undefined, r.error);
  return env;
}

const DECLARED = {
  claude: ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR'],
  codex: ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_HOME'],
  agy: ['GEMINI_API_KEY', 'GOOGLE_APPLICATION_CREDENTIALS'],
  opencode: ['OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY', 'OPENCODE_API_KEY'],
  kilo: ['KILO_API_KEY', 'OPENROUTER_API_KEY'],
  t3: ['SSH_AUTH_SOCK', 'ROOSTR_T3_MCP_TOKEN', 'T3CODE_HOME'],
};

test('a real worker process cannot see an unrelated secret of the parent', async () => {
  await withEnv({ UNRELATED_SECRET_KEY: 'leak-me', LC_ALL: 'C' }, async () => {
    const logFile = path.join(root, 'real.log');
    const r = await runner.spawnHeadless({
      kind: 'custom',
      bin: process.execPath,
      args: ['-e', 'console.log(JSON.stringify(process.env))'],
      cwd: root,
      logFile,
      ungoverned: true,
    });
    assert.equal(r.error, undefined, r.error);
    let seen = null;
    for (let i = 0; i < 200 && !seen; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      try {
        seen = JSON.parse(fs.readFileSync(logFile, 'utf8'));
      } catch {
        // Not written yet.
      }
    }
    assert.ok(seen, 'the worker printed its environment');
    assert.equal(seen.UNRELATED_SECRET_KEY, undefined);
    assert.equal(seen.PATH, process.env.PATH);
    assert.equal(seen.LC_ALL, 'C');
    assert.equal(seen.ROOSTR_WORKER, '1');
  });
});

for (const kind of runner.KINDS) {
  test(`${kind}: receives its declared variables and no unrelated secret`, async () => {
    const mine = Object.fromEntries((DECLARED[kind] || []).map((n) => [n, `value-of-${n}`]));
    const vars = { ...mine, UNRELATED_SECRET_KEY: 'leak-me', AWS_SECRET_ACCESS_KEY: 'leak-me' };
    await withEnv(vars, async () => {
      const env = await envFor(kind);
      for (const [name, value] of Object.entries(mine)) assert.equal(env[name], value, name);
      assert.equal(env.UNRELATED_SECRET_KEY, undefined);
      assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
      assert.equal(env.PATH, process.env.PATH);
      assert.equal(env.ROOSTR_STATE_DIR, process.env.ROOSTR_STATE_DIR);
      if (kind === 'dsh') assert.equal(env.EXPLABS_API_KEY, 'dsh-key');
    });
  });
}

test('one tool does not receive the key of another', async () => {
  await withEnv({ OPENAI_API_KEY: 'o', ANTHROPIC_API_KEY: 'a', EXPLABS_API_KEY: 'e' }, async () => {
    const claude = await envFor('claude');
    assert.equal(claude.OPENAI_API_KEY, undefined);
    assert.equal(claude.EXPLABS_API_KEY, undefined);
    assert.equal((await envFor('codex')).ANTHROPIC_API_KEY, undefined);
  });
});

test('roostr credentials are not part of the base list', async () => {
  const vars = {
    ROOSTR_RELAY_ADMIN_TOKEN: 'admin',
    ROOSTR_MUSESIGHT_TOKEN: 'mem',
    ROOSTR_T3_MCP_TOKEN: 'file',
    ROOSTR_MEMORY: 'off',
  };
  await withEnv(vars, async () => {
    const env = await envFor('claude');
    assert.equal(env.ROOSTR_RELAY_ADMIN_TOKEN, undefined);
    assert.equal(env.ROOSTR_MUSESIGHT_TOKEN, undefined);
    assert.equal(env.ROOSTR_T3_MCP_TOKEN, undefined);
    assert.equal(env.ROOSTR_MEMORY, 'off');
  });
});

test('claude gets cloud credentials only when the matching switch is on', () => {
  const source = { AWS_SECRET_ACCESS_KEY: 's', CLOUD_ML_REGION: 'r' };
  assert.deepEqual(capabilities.allowedEnv('claude', source), {});
  const off = capabilities.allowedEnv('claude', { ...source, CLAUDE_CODE_USE_BEDROCK: '0' });
  assert.equal(off.AWS_SECRET_ACCESS_KEY, undefined);
  const bedrock = capabilities.allowedEnv('claude', { ...source, CLAUDE_CODE_USE_BEDROCK: '1' });
  assert.equal(bedrock.AWS_SECRET_ACCESS_KEY, 's');
  const vertex = capabilities.allowedEnv('claude', { ...source, CLAUDE_CODE_USE_VERTEX: '1' });
  assert.equal(vertex.CLOUD_ML_REGION, 'r');
});

test('workerEnv.pass adds exact names and prefixes', async () => {
  await withEnv({ MY_PROVIDER_KEY: 'p', MYCORP_ONE: '1', OTHER_SECRET: 'x' }, async () => {
    fs.writeFileSync(process.env.ROOSTR_CONFIG, JSON.stringify({
      workerEnv: { pass: ['MY_PROVIDER_KEY', 'MYCORP_*'] },
    }));
    const env = await envFor('opencode');
    assert.equal(env.MY_PROVIDER_KEY, 'p');
    assert.equal(env.MYCORP_ONE, '1');
    assert.equal(env.OTHER_SECRET, undefined);
  });
});

test('config: workerEnv.pass rejects a bare star and bad entries, and round-trips', () => {
  const { config: out, warnings } = config.normalize({
    workerEnv: { pass: ['*', 'A_B', 'C_*', 'no spaces', 7] },
  });
  assert.deepEqual(out.workerEnv.pass, ['A_B', 'C_*']);
  assert.equal(warnings.filter((w) => w.startsWith('workerEnv.pass')).length, 3);
  assert.deepEqual(config.normalize(out).config.workerEnv.pass, ['A_B', 'C_*']);
  assert.deepEqual(config.normalize({ workerEnv: { pass: 'A' } }).config.workerEnv.pass, []);
});

test('every runner kind declares its environment', () => {
  for (const kind of runner.KINDS) {
    assert.ok(Array.isArray(capabilities.TOOL_ENV[kind].names), kind);
  }
});

test('env-scrub: a claude worker never inherits the launching session', () => {
  const { allowedEnv } = require('../src/tools/capabilities');
  const parent = {
    CLAUDE_CODE_MESSAGING_TOKEN: 't',
    CLAUDE_CODE_MESSAGING_SOCKET: 's',
    CLAUDE_CODE_SESSION_ID: 'i',
    CLAUDE_CODE_CHILD_SESSION: '1',
    CLAUDE_CODE_OAUTH_TOKEN: 'login',
  };
  assert.deepEqual(allowedEnv('claude', parent), { CLAUDE_CODE_OAUTH_TOKEN: 'login' });
  assert.equal(allowedEnv('claude', parent, ['CLAUDE_CODE_SESSION_ID']).CLAUDE_CODE_SESSION_ID, 'i');
});

test('env-scrub: roostr pointers to secret files do not reach a worker', () => {
  const { allowedEnv } = require('../src/tools/capabilities');
  const parent = {
    ROOSTR_RELAY_ADMIN_TOKEN_FILE: 'a',
    ROOSTR_WEBHOOK_SECRET_FILE: 'b',
    ROOSTR_SECRETS_DIR: 'c',
    ROOSTR_TOKENS: 'd',
    ROOSTR_STATE_DIR: 'state',
  };
  assert.deepEqual(allowedEnv('claude', parent), { ROOSTR_STATE_DIR: 'state' });
});

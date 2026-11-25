'use strict';
// The SSH shim for mac-marked T3 work. A mac task is not a local thread: it is
// an `ssh` process that calls the t3 CLI on the linked Mac. Everything here
// builds argv arrays only, so there is no shell anywhere.
//
// The shim deliberately stays low level. It resolves `t3Remote` settings (config
// plus the ROOSTR_T3_REMOTE_HOST / ROOSTR_T3_REMOTE_MAP overrides), maps a local
// path onto the Mac checkout, probes the link and runs a preflight. The t3
// adapter and the runner own the actual thread argv.

const { execFile } = require('child_process');
const t3mcp = require('./t3mcp');

const PROBE_TTL_MS = 30 * 1000;
const DEFAULT_CONNECT_TIMEOUT_MS = 2000;
const MIN_CONNECT_TIMEOUT_MS = 100;
const MAX_CONNECT_TIMEOUT_MS = 60000;
const HOST_RE = /^[A-Za-z0-9_.:@-]+$/;

// { host, at, value, stderr } or null. Keyed by host so a settings change does
// not serve a stale answer for a different Mac.
let probeCache = null;

function clean(value, max = 240) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\x00-\x1f\x7f-\x9f]/g, '').trim().slice(0, max);
}

function usableHost(value) {
  const host = clean(value, 200);
  return host && HOST_RE.test(host) ? host : '';
}

function clampTimeout(value) {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return DEFAULT_CONNECT_TIMEOUT_MS;
  return Math.min(MAX_CONNECT_TIMEOUT_MS, Math.max(MIN_CONNECT_TIMEOUT_MS, Math.round(ms)));
}

// The environment base URL of the T3 orchestrator MCP, without a trailing slash
// or a duplicated `/mcp`. Anything that is not http(s) is dropped.
function usableUrl(value) {
  const raw = clean(value, 300).replace(/\/+$/, '').replace(/\/mcp$/i, '');
  if (!raw) return '';
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? raw : '';
  } catch {
    return '';
  }
}

function usableTransport(value) {
  const raw = clean(value, 8).toLowerCase();
  return raw === 'mcp' ? 'mcp' : 'ssh';
}

// A pair list is accepted as an object or as `local=remote` strings. The first
// local prefix wins on a duplicate.
function normalizeMap(raw) {
  const out = {};
  const pairs = [];
  if (Array.isArray(raw)) {
    pairs.push(...raw);
  } else if (raw && typeof raw === 'object') {
    pairs.push(...Object.entries(raw).map(([local, remote]) => `${local}=${remote}`));
  }
  for (const pair of pairs) {
    if (typeof pair !== 'string') continue;
    const at = pair.indexOf('=');
    if (at <= 0 || at === pair.length - 1) continue;
    const local = normalizePrefix(pair.slice(0, at));
    const remote = clean(pair.slice(at + 1), 400).replace(/\/+$/, '');
    if (!local || !remote) continue;
    if (!Object.prototype.hasOwnProperty.call(out, local)) out[local] = remote;
  }
  return out;
}

function parseMapEnv(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  return normalizeMap(value.split(','));
}

function normalizePrefix(value) {
  const path = clean(value, 400).replace(/\/+$/, '');
  if (!path) return '';
  return path === '' ? '/' : path;
}

function configRemote(options = {}) {
  if (options.t3Remote && typeof options.t3Remote === 'object') return options.t3Remote;
  let config = options.config;
  if (!config) {
    try {
      config = require('./config').loadConfig().config;
    } catch {
      config = null;
    }
  }
  return config && typeof config === 'object' && config.t3Remote && typeof config.t3Remote === 'object'
    ? config.t3Remote
    : {};
}

// Config is the base; an environment variable always wins so a machine can be
// pointed at a Mac without editing the stored file.
function settings(options = {}) {
  const raw = configRemote(options);
  const out = {
    sshHost: usableHost(raw.sshHost),
    cwdMap: normalizeMap(raw.cwdMap),
    connectTimeoutMs: clampTimeout(raw.connectTimeoutMs),
    transport: usableTransport(raw.transport),
    mcpUrl: usableUrl(raw.mcpUrl),
    environmentId: clean(raw.environmentId, 200),
    tokenFile: clean(raw.tokenFile, 400),
  };
  const envHost = usableHost(process.env.ROOSTR_T3_REMOTE_HOST);
  if (envHost) out.sshHost = envHost;
  const envMap = parseMapEnv(process.env.ROOSTR_T3_REMOTE_MAP);
  if (envMap) out.cwdMap = envMap;
  const envTransport = clean(process.env.ROOSTR_T3_TRANSPORT, 8).toLowerCase();
  if (envTransport) out.transport = usableTransport(envTransport);
  const envUrl = usableUrl(process.env.ROOSTR_T3_MCP_URL);
  if (envUrl) out.mcpUrl = envUrl;
  const envEnvironment = clean(process.env.ROOSTR_T3_MCP_ENVIRONMENT_ID, 200);
  if (envEnvironment) out.environmentId = envEnvironment;
  const envToken = clean(process.env.ROOSTR_T3_MCP_TOKEN, 400);
  if (envToken) out.tokenFile = envToken;
  return out;
}

// The transport a mac call actually takes. MCP requires both the explicit
// `mcp` setting and a readable token file; everything else is ssh. The reason
// is returned so a fallback can be recorded instead of being invisible.
function transportFor(options = {}) {
  const used = options.transport !== undefined || options.mcpUrl !== undefined || options.sshHost !== undefined
    ? options
    : settings(options);
  if (used.transport !== 'mcp') return { transport: 'ssh', reason: 'transport is ssh' };
  if (!used.mcpUrl) return { transport: 'ssh', reason: 'no mcpUrl configured' };
  const state = t3mcp.tokenState({ tokenFile: options.tokenFile || used.tokenFile });
  if (!state.ok) return { transport: 'ssh', reason: state.error };
  return { transport: 'mcp', reason: state.modeOk ? 'mcp' : `mcp (token mode 0${(state.mode & 0o777).toString(8)})` };
}

function mcpOptions(used = {}, options = {}) {
  return t3mcp.connection(used, options);
}

// The Mac path of the same repo, by longest local prefix. An unmapped path is
// returned unchanged rather than silently pointing at a wrong place.
function mapCwd(cwd, options = {}) {
  const settingsUsed = options.sshHost !== undefined ? options : settings(options);
  const local = normalizePrefix(cwd || '.');
  let best = '';
  let rest = '';
  for (const prefix of Object.keys(settingsUsed.cwdMap || {})) {
    const head = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
    if (local === head || local.startsWith(`${head}/`)) {
      if (prefix.length > best.length) {
        best = prefix;
        rest = local.slice(head.length);
      }
    }
  }
  if (!best) return local || '.';
  const remote = settingsUsed.cwdMap[best];
  return `${remote}${rest}` || remote;
}

// One path as the Mac must see it. A relative path (a brief or report inside
// the worktree) is already worktree-relative once the worktree itself is
// mapped, so it is returned unchanged. An absolute path under a cwdMap prefix
// is rewritten through mapCwd. In strict mode an absolute path outside every
// prefix is refused with a readable error instead of being silently left
// pointing at this machine; a non-strict call leaves it unchanged, like mapCwd.
function mapPath(p, options = {}, opts = {}) {
  const settingsUsed = options.sshHost !== undefined ? options : settings(options);
  const value = typeof p === 'string' ? p.trim() : '';
  if (!value || value.charAt(0) !== '/') return value;
  const mapped = mapCwd(value, settingsUsed);
  if (mapped !== value) return mapped;
  if (!opts.strict) return value;
  const prefixes = Object.keys(settingsUsed.cwdMap || {});
  const covered = prefixes.length ? prefixes.join(', ') : 'none configured';
  throw new Error(`no cwdMap entry covers ${value} (covered prefixes: ${covered})`);
}

// ssh options shared by every call. BatchMode=yes means a missing key fails
// fast instead of asking for a passphrase and hanging a worker. accept-new
// pins a first-use host key without a prompt; there is no `--` terminator in
// OpenSSH, so the remote command starts straight after the host.
function sshBase(options = {}) {
  const settingsUsed = options.sshHost !== undefined ? options : settings(options);
  const seconds = Math.max(1, Math.ceil(clampTimeout(settingsUsed.connectTimeoutMs) / 1000));
  return ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=accept-new', '-o', `ConnectTimeout=${seconds}`];
}

function sshInvocation(remoteArgs, options = {}) {
  const settingsUsed = options.sshHost !== undefined ? options : settings(options);
  const host = usableHost(settingsUsed.sshHost);
  if (!host) throw new Error('t3 remote needs sshHost');
  return { bin: 'ssh', args: [...sshBase(settingsUsed), host, ...remoteArgs.map(String)] };
}

function runSsh(args, options = {}, timeoutMs) {
  return new Promise((resolve) => {
    const execFn = options.execFile || execFile;
    const timeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_CONNECT_TIMEOUT_MS + 2000;
    execFn('ssh', args, { timeout }, (error, stdout, stderr) => {
      resolve({
        ok: !error,
        code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout: String(stdout || ''),
        stderr: String(stderr || '').trim(),
        error: error || null,
      });
    });
  });
}

function resetProbe() {
  probeCache = null;
}

// Truth about the link, never a start. Cached for 30 s in both directions so a
// sleeping Mac costs one short connect attempt rather than one per row.
async function probeDetail(options = {}) {
  const settingsUsed = options.sshHost !== undefined ? options : settings(options);
  const host = usableHost(settingsUsed.sshHost);
  const now = Date.now();
  const ttl = Number(options.cacheTtlMs) >= 0 ? Number(options.cacheTtlMs) : PROBE_TTL_MS;
  if (!options.force && probeCache && probeCache.host === host && now - probeCache.at < ttl) {
    return { online: probeCache.value, stderr: probeCache.stderr };
  }
  let value = false;
  let stderr = '';
  if (!host) {
    stderr = 'no sshHost configured';
  } else {
    try {
      const result = await runSsh(
        [...sshBase(settingsUsed), host, 'true'],
        options,
        settingsUsed.connectTimeoutMs + 2000,
      );
      value = result.ok;
      stderr = result.stderr;
    } catch (e) {
      stderr = clean(e && e.message, 400);
    }
  }
  probeCache = { host, at: now, value, stderr };
  return { online: value, stderr };
}

async function probe(options = {}) {
  return (await probeDetail(options)).online;
}

// A real remote call before a run starts: it proves ssh, the Mac-side t3 and
// the version in one step, and hands back the remote stderr line verbatim.
async function preflight(options = {}) {
  const settingsUsed = options.sshHost !== undefined ? options : settings(options);
  const host = usableHost(settingsUsed.sshHost);
  if (!host) return { ok: false, stdout: '', stderr: 'no sshHost configured' };
  try {
    const result = await runSsh(
      [...sshBase(settingsUsed), host, 't3', '--version'],
      options,
      settingsUsed.connectTimeoutMs + 4000,
    );
    return { ok: result.ok, stdout: result.stdout.trim(), stderr: result.stderr };
  } catch (e) {
    return { ok: false, stdout: '', stderr: clean(e && e.message, 400) };
  }
}

module.exports = {
  PROBE_TTL_MS,
  DEFAULT_CONNECT_TIMEOUT_MS,
  settings,
  transportFor,
  mcpOptions,
  mapCwd,
  mapPath,
  sshBase,
  sshInvocation,
  probe,
  probeDetail,
  preflight,
  resetProbe,
};

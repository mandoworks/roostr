'use strict';

const os = require('os');
const path = require('path');

function loadConfig(env = process.env) {
  const portRaw = env.PORT || '8960';
  const port = Number.parseInt(portRaw, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid PORT: ${portRaw}`);
  }

  const homeDir = env.HOME || os.homedir();
  const configDir = env.ROOSTR_DASHBOARD_CONFIG_DIR
    || path.join(homeDir, '.config', 'roostr-dashboard');

  // Every machine-specific default is overridable; the fallbacks are relative
  // to the home directory so a standalone checkout never hardcodes a host path.
  const museDir = env.ROOSTR_MUSE_DIR || path.join(homeDir, '.roostr');
  const primaryHost = env.ROOSTR_PRIMARY_HOST || 'ovh';
  // One origin for the browser write gate and the passkey RP. Deploy the same
  // value into ROOSTR_PUBLIC_ORIGIN for the dashboard and the web service.
  const publicOrigin = env.ROOSTR_PUBLIC_ORIGIN || env.ORIGIN || null;
  if (publicOrigin) {
    let parsed;
    try { parsed = new URL(publicOrigin); } catch { parsed = null; }
    if (!parsed || parsed.protocol !== 'https:') {
      throw new Error(`ROOSTR_PUBLIC_ORIGIN must be an absolute https URL: ${publicOrigin}`);
    }
  }
  const staticDir = env.STATIC_DIR || path.join(museDir, 'agents');
  const roostrStateDir = env.ROOSTR_STATE_DIR || path.join(homeDir, '.roostr');
  const roostrRepoDir = env.ROOSTR_REPO_DIR || path.resolve(__dirname, '..', '..');
  const piorelayBase = env.PIORELAY_BASE || 'http://100.123.63.122:3016/api/v1';

  return {
    host: '127.0.0.1',
    port,
    rpId: env.RP_ID || (publicOrigin ? new URL(publicOrigin).hostname : primaryHost),
    origin: publicOrigin || `https://${primaryHost}`,
    staticDir,
    roostrStateDir,
    roostrRepoDir,
    piorelayBase,
    namesPath: env.NAMES_PATH || path.join(staticDir, 'names.json'),
    statusPath: env.AGENT_STATUS_PATH || path.join(museDir, 'agent-status', 'status.json'),
    publicDir: path.join(__dirname, '..', 'public'),
    configDir,
    allowAddCredential: env.ALLOW_ADD_CREDENTIAL === '1',
    herdrBin: env.HERDR_BIN_PATH || 'herdr',
    herdrTimeoutMs: 10000,
    snapshotCacheTtlMs: 1000,
    sessionTtlMs: 12 * 60 * 60 * 1000,
    cookieName: 'roostr_session',
    rateLimitMax: 20,
    rateLimitWindowMs: 10000,
    allowedRoots: env.ROOSTR_SPAWN_ROOTS
      ? env.ROOSTR_SPAWN_ROOTS.split(':').map((v) => v.trim()).filter(Boolean)
      : [roostrRepoDir],
  };
}

module.exports = { loadConfig };

'use strict';
// `roostr memory status [--json]`: is project memory on, which bank would this
// directory use, does that bank exist, how fast is one recall, and what is
// waiting in the spool. Read only: it never writes to the server or the spool.

const memory = require('./memory');
const config = require('./config');
const ledger = require('./ledger');

const USAGE = 'usage: roostr memory status [--json]\n';
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const RECALL_QUERY = 'current decisions, conventions and open problems';

function offReason(env, settings) {
  const flag = String(env.ROOSTR_MEMORY || '').trim().toLowerCase();
  if (['off', '0', 'false', 'no'].includes(flag)) return 'ROOSTR_MEMORY=off';
  if (!settings.url) return 'no URL (set memory.url or ROOSTR_MUSESIGHT_URL)';
  return 'disabled in config (memory.enabled)';
}

// Host and port only: never the path, credentials or token.
function urlHost(url) {
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

function spoolStats(file, at) {
  const entries = memory.readSpool(file);
  const times = entries.map((e) => Date.parse(e.at)).filter(Number.isFinite);
  const oldest = times.length ? Math.min(...times) : null;
  return { lines: entries.length, oldestAgeSeconds: oldest === null ? null : Math.max(0, Math.round((at - oldest) / 1000)) };
}

function noteCounts(entries, at) {
  const counts = { memory_recall: 0, memory_retain: 0 };
  for (const entry of entries) {
    if (!Object.prototype.hasOwnProperty.call(counts, entry.event)) continue;
    const when = Date.parse(entry.at);
    if (Number.isFinite(when) && at - when <= WEEK_MS) counts[entry.event] += 1;
  }
  return counts;
}

async function status(deps = {}) {
  const env = deps.env || process.env;
  const cfg = deps.config === undefined ? config.loadConfig().config : deps.config;
  const s = memory.settings({ config: cfg, env, fetch: deps.fetch, spoolFile: deps.spoolFile });
  const at = deps.now ? deps.now() : Date.now();
  const bank = s.bank || memory.repoBank(deps.cwd || process.cwd(), s.bankPrefix);
  let entries = [];
  try {
    entries = ledger.readEntries(deps.ledgerFile);
  } catch {
    // An unreadable ledger reports zero notes.
  }
  const report = {
    enabled: s.enabled,
    reason: s.enabled ? 'configured' : offReason(env, s),
    host: s.url ? urlHost(s.url) : null,
    bank,
    exists: null,
    recall: null,
    spool: spoolStats(s.spoolFile, at),
    notes7d: noteCounts(entries, at),
    healthy: true,
  };
  if (!s.enabled) return report;
  report.exists = await memory.bankExists(bank, { settings: s });
  if (report.exists !== false) {
    const started = Date.now();
    const res = await memory.recall(RECALL_QUERY, { bank, env, config: cfg, fetch: deps.fetch, spoolFile: deps.spoolFile });
    report.recall = { ok: res.ok, ms: Date.now() - started, memories: res.memories.length, error: res.error };
  }
  report.healthy = report.exists === true && report.recall.ok;
  return report;
}

function format(r) {
  const exists = r.exists === true ? 'exists' : r.exists === false ? 'MISSING' : r.enabled ? 'unknown (server did not answer)' : 'not checked';
  const lines = [
    `memory   ${r.enabled ? 'enabled' : 'off'}: ${r.reason}`,
    `server   ${r.host || 'none'}`,
    `bank     ${r.bank} (${exists})`,
  ];
  if (r.recall) {
    lines.push(`recall   ${r.recall.ok ? `ok, ${r.recall.memories} memories` : `failed: ${r.recall.error}`} in ${r.recall.ms} ms`);
  }
  const age = r.spool.oldestAgeSeconds === null ? '' : `, oldest ${Math.floor(r.spool.oldestAgeSeconds / 3600)} h`;
  lines.push(`spool    ${r.spool.lines} line(s)${age}`);
  lines.push(`7 days   ${r.notes7d.memory_recall} memory_recall, ${r.notes7d.memory_retain} memory_retain ledger note(s)`);
  return `${lines.join('\n')}\n`;
}

async function main(argv = [], deps = {}) {
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const rest = argv.filter((a) => a !== '--json');
  if (rest.length !== 1 || rest[0] !== 'status') {
    stderr.write(USAGE);
    return 2;
  }
  const report = await status(deps);
  stdout.write(argv.includes('--json') ? `${JSON.stringify(report, null, 2)}\n` : format(report));
  return report.healthy ? 0 : 1;
}

module.exports = { status, format, main };

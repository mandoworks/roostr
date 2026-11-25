'use strict';

// Personal board data. Every query behind this module is scoped through
// `user_keys` in the store, so a user only ever sees the keys they claimed.
// The aggregation rules stay here, away from the database, so they are testable
// and a store that returns more rows than asked for cannot widen the page.

const RECENT_LIMIT = 50;

function count(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function money(value) {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function ratio(part, whole) {
  return whole ? Math.round((part / whole) * 10000) / 10000 : 0;
}

// One aggregate row becomes the fixed totals shape the page renders, so junk
// from the driver (numeric strings, nulls) never leaks into a template.
function totalsFrom(raw) {
  const row = raw || {};
  const runs = count(row.runs);
  const firstTryPass = Math.min(runs, count(row.first_try_pass));
  const verifiedRuns = Math.min(runs, count(row.verified_runs));
  return {
    runs,
    firstTryPass,
    passRate: ratio(firstTryPass, runs),
    rework: count(row.rework),
    spendUsd: money(row.spend_usd),
    verifiedShare: ratio(verifiedRuns, runs),
  };
}

function breakdownFrom(raw) {
  const row = raw || {};
  const runs = count(row.runs);
  const firstTryPass = Math.min(runs, count(row.first_try_pass));
  return {
    tool: row.tool,
    model: row.model,
    effort: row.effort,
    runs,
    passRate: ratio(firstTryPass, runs),
    spendUsd: money(row.spend_usd),
    rework: count(row.rework),
  };
}

function durationMs(row) {
  if (row.duration_ms === null || row.duration_ms === undefined) return null;
  const n = Number(row.duration_ms);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function tokensObject(raw) {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value;
}

function tokensFrom(raw) {
  const value = tokensObject(raw);
  if (!value) return null;
  const n = Number(value.v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

// Provenance is a closed set. A tag we cannot name is dropped here and the page
// says `unknown`, so a hand-fed or older row never invents a source.
const TOKEN_PROVENANCES = new Set(['reported', 'estimated']);
const COST_SOURCES = new Set(['measured', 'estimated', 'n/a']);

function tokenProvenanceFrom(raw) {
  const value = tokensObject(raw);
  if (!value || typeof value.provenance !== 'string') return null;
  const source = value.provenance.trim();
  return TOKEN_PROVENANCES.has(source) ? source : null;
}

function costSourceFrom(raw) {
  const source = typeof raw === 'string' ? raw.trim() : '';
  return COST_SOURCES.has(source) ? source : null;
}

// The stored label already went through ingest, but sanitize again so a row
// written by an older or hand-fed driver still renders as one quiet line.
function labelFrom(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  return Array.from(text).slice(0, 80).join('').trim();
}

// The driver may hand skills back as JSON, JSON text or an array. Keep only the
// safe name/hash shape and the read flag; the page links the name.
function skillsFrom(raw) {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const skill of value) {
    if (!skill || typeof skill.name !== 'string' || !skill.name) continue;
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(skill.name)) continue;
    out.push({ name: skill.name, hash: typeof skill.hash === 'string' ? skill.hash : null, read: skill.read === true });
    if (out.length === 3) break;
  }
  return out;
}

function recentFrom(row) {
  return {
    id: row.id,
    at: row.at,
    host: row.host,
    tool: row.tool,
    model: row.model,
    effort: row.effort,
    kind: row.kind,
    taskLabel: labelFrom(row.task_label),
    outcome: row.outcome,
    durationMs: durationMs(row),
    rework: count(row.rework),
    tokens: tokensFrom(row.tokens),
    tokenProvenance: tokenProvenanceFrom(row.tokens),
    costUsd: row.cost_usd === null || row.cost_usd === undefined ? null : money(row.cost_usd),
    costSource: costSourceFrom(row.cost_source),
    anomaly: Boolean(row.anomaly),
    signed: Boolean(row.verified),
    skills: skillsFrom(row.skills),
    private: Boolean(row.private),
  };
}

async function load(store, userId) {
  const [rawTotals, rawBreakdown, rawRecent, rawKeys] = await Promise.all([
    store.userTotals(userId),
    store.userBreakdown(userId),
    store.recentContributions(userId, RECENT_LIMIT),
    store.claimedKeys(userId),
  ]);
  return {
    totals: totalsFrom(rawTotals),
    breakdown: (Array.isArray(rawBreakdown) ? rawBreakdown : []).map(breakdownFrom),
    recent: (Array.isArray(rawRecent) ? rawRecent : []).slice(0, RECENT_LIMIT).map(recentFrom),
    keys: Array.isArray(rawKeys) ? rawKeys : [],
  };
}

module.exports = {
  RECENT_LIMIT,
  totalsFrom,
  breakdownFrom,
  labelFrom,
  tokensFrom,
  tokenProvenanceFrom,
  costSourceFrom,
  skillsFrom,
  recentFrom,
  load,
};

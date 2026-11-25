'use strict';

// Retention folding: public rows older than the window move into `model_folds`
// in one transaction and leave `contributions`. The leaderboard adds the fold
// rows back, so every rate stays exact for all time while the live table, the
// per-key cap count and the dashboard stay small.
//
// Folding is public rows only. A private row is still owned by a user and is
// still in their export, so it never leaves the live table.

const DEFAULT_RETENTION_DAYS = 730; // 24 months
const FOLD_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

// `ROOSTR_WEB_RETENTION_DAYS` overrides the window for an operator. A value
// that is not a positive number falls back to the default.
function retentionDays(env = process.env) {
  const raw = String(env.ROOSTR_WEB_RETENTION_DAYS || '').trim();
  if (!raw) return DEFAULT_RETENTION_DAYS;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_RETENTION_DAYS;
}

function cutoffFor(nowMs, days = DEFAULT_RETENTION_DAYS) {
  const ms = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  return new Date(ms - days * DAY_MS);
}

// The startup job only folds when the state row is missing, unreadable or at
// least a day old. Two starts inside a day fold once.
function dueForFold(lastFoldAt, nowMs, intervalMs = FOLD_INTERVAL_MS) {
  if (!lastFoldAt) return true;
  const last = lastFoldAt instanceof Date ? lastFoldAt.getTime() : new Date(lastFoldAt).getTime();
  if (!Number.isFinite(last)) return true;
  return nowMs - last >= intervalMs;
}

const COUNT_SQL =
  'select count(*)::int as n from contributions where at < $1 and not private';

const FOLD_SQL = `
  insert into model_folds
    (tool, model, effort, runs, first_try_pass, anomaly_runs, cost_runs,
     cost_passes, cost_sum, verified_runs, github_logins, first_at, last_at, folded_through)
  select
    c.tool,
    c.model,
    c.effort,
    count(*)::int,
    count(*) filter (where c.outcome = 'pass' and c.rework = 0)::int,
    count(*) filter (where c.anomaly)::int,
    count(c.cost_usd)::int,
    count(*) filter (where c.cost_usd is not null and c.outcome = 'pass' and c.rework = 0)::int,
    coalesce(sum(c.cost_usd), 0),
    count(*) filter (where k.verified)::int,
    coalesce((
      select array_agg(distinct u.github_login)
      from contributions c2
      join user_keys uk on uk.key_id = c2.key_id
      join users u on u.id = uk.user_id
      where c2.at < $1 and not c2.private
        and c2.tool = c.tool and c2.model = c.model and c2.effort = c.effort
        and u.github_login is not null
    ), '{}'),
    min(c.at),
    max(c.at),
    $1
  from contributions c
  join keys k on k.id = c.key_id
  where c.at < $1 and not c.private
  group by c.tool, c.model, c.effort
  on conflict (tool, model, effort) do update set
    runs = model_folds.runs + excluded.runs,
    first_try_pass = model_folds.first_try_pass + excluded.first_try_pass,
    anomaly_runs = model_folds.anomaly_runs + excluded.anomaly_runs,
    cost_runs = model_folds.cost_runs + excluded.cost_runs,
    cost_passes = model_folds.cost_passes + excluded.cost_passes,
    cost_sum = model_folds.cost_sum + excluded.cost_sum,
    verified_runs = model_folds.verified_runs + excluded.verified_runs,
    github_logins = (
      select coalesce(array_agg(distinct login), '{}')
      from unnest(model_folds.github_logins || excluded.github_logins) as login
    ),
    first_at = least(model_folds.first_at, excluded.first_at),
    last_at = greatest(model_folds.last_at, excluded.last_at),
    folded_through = greatest(model_folds.folded_through, excluded.folded_through)
`;

const DELETE_SQL =
  'delete from contributions where at < $1 and not private';

const STATE_SQL = `
  insert into retention_state (id, folded_through, last_fold_at)
  values (1, $1, $2)
  on conflict (id) do update set
    folded_through = greatest(coalesce(retention_state.folded_through, excluded.folded_through), excluded.folded_through),
    last_fold_at = excluded.last_fold_at
`;

// Count, insert the aggregate, delete exactly the rows that were counted and
// record the fold, all on one client inside one transaction. A failure rolls
// the whole thing back, so a half fold can never drop rows without counting
// them. Re-running is safe: deleted rows no longer match the cutoff and the
// upsert adds nothing.
async function foldOnce({ connect, nowMs = Date.now(), days = DEFAULT_RETENTION_DAYS } = {}) {
  if (typeof connect !== 'function') throw new Error('fold needs a connect function');
  const cutoff = cutoffFor(nowMs, days);
  const client = await connect();
  try {
    await client.query('begin');
    const counted = await client.query(COUNT_SQL, [cutoff]);
    const folded = counted && counted.rows && counted.rows[0] ? Number(counted.rows[0].n) || 0 : 0;
    if (folded === 0) {
      // Still record the attempt so the 24h guard holds, and commit the empty
      // transaction rather than leave one open.
      await client.query(STATE_SQL, [cutoff, new Date(nowMs)]);
      await client.query('commit');
      return { folded: 0, cutoff: cutoff.toISOString(), skipped: true };
    }
    await client.query(FOLD_SQL, [cutoff]);
    await client.query(DELETE_SQL, [cutoff]);
    await client.query(STATE_SQL, [cutoff, new Date(nowMs)]);
    await client.query('commit');
    return { folded, cutoff: cutoff.toISOString(), skipped: false };
  } catch (err) {
    try {
      await client.query('rollback');
    } catch {
      // The connection may already be gone; the original error is what matters.
    }
    throw err;
  } finally {
    if (client && typeof client.release === 'function') client.release();
  }
}

// The startup job. A throw here must never stop the server, so the error is
// returned. The caller logs it.
async function runDailyFold(store, { nowMs = Date.now(), days = retentionDays(), intervalMs = FOLD_INTERVAL_MS } = {}) {
  if (!store || typeof store.lastFoldAt !== 'function' || typeof store.foldOlderThan !== 'function') {
    return { ran: false, reason: 'store has no fold methods' };
  }
  try {
    const last = await store.lastFoldAt();
    if (!dueForFold(last, nowMs, intervalMs)) return { ran: false, reason: 'folded within 24h' };
    const result = await store.foldOlderThan({ nowMs, days });
    return { ran: true, ...result };
  } catch (err) {
    return { ran: false, reason: 'fold failed', error: (err && err.message) || String(err) };
  }
}

module.exports = {
  DEFAULT_RETENTION_DAYS,
  FOLD_INTERVAL_MS,
  COUNT_SQL,
  FOLD_SQL,
  DELETE_SQL,
  STATE_SQL,
  retentionDays,
  cutoffFor,
  dueForFold,
  foldOnce,
  runDailyFold,
};

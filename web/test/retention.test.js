'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const retention = require('../lib/retention');
const { rank, combineWithFolds } = require('../lib/leaderboard');

const NOW = Date.parse('2026-11-25T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;

function row(overrides = {}) {
  return {
    tool: 'opencode',
    model: 'm',
    effort: 'low',
    outcome: 'pass',
    rework: 0,
    anomaly: false,
    cost_usd: 0.01,
    verified: false,
    private: false,
    at: new Date(NOW - 800 * DAY),
    ...overrides,
  };
}

// A tiny in-memory stand-in for a pg client. It answers exactly the SQL the
// module sends, so the transaction order and the arithmetic are exercised
// without a database.
function fakeDb(rows) {
  const db = {
    rows: rows.map((r) => ({ ...r })),
    folds: new Map(),
    state: { folded_through: null, last_fold_at: null },
    log: [],
    deleted: 0,
    released: 0,
    snapshot: null,
    failOn: null,
  };

  function publicOld(cutoff) {
    return db.rows.filter((r) => !r.private && r.at < cutoff);
  }

  function foldIn(cutoff) {
    const groups = new Map();
    for (const r of publicOld(cutoff)) {
      const key = JSON.stringify([r.tool, r.model, r.effort]);
      const g = groups.get(key) || {
        tool: r.tool,
        model: r.model,
        effort: r.effort,
        runs: 0,
        first_try_pass: 0,
        anomaly_runs: 0,
        cost_runs: 0,
        cost_sum: 0,
        verified_runs: 0,
        github_logins: [],
        first_at: r.at,
        last_at: r.at,
        folded_through: cutoff,
      };
      g.runs += 1;
      if (r.outcome === 'pass' && r.rework === 0) g.first_try_pass += 1;
      if (r.anomaly) g.anomaly_runs += 1;
      if (r.cost_usd !== null && r.cost_usd !== undefined) {
        g.cost_runs += 1;
        g.cost_sum += Number(r.cost_usd);
      }
      if (r.verified) g.verified_runs += 1;
      for (const login of r.github_logins || []) {
        if (!g.github_logins.includes(login)) g.github_logins.push(login);
      }
      if (r.at < g.first_at) g.first_at = r.at;
      if (r.at > g.last_at) g.last_at = r.at;
      groups.set(key, g);
    }
    for (const [key, g] of groups) {
      const prev = db.folds.get(key);
      if (!prev) {
        db.folds.set(key, g);
      } else {
        prev.runs += g.runs;
        prev.first_try_pass += g.first_try_pass;
        prev.anomaly_runs += g.anomaly_runs;
        prev.cost_runs += g.cost_runs;
        prev.cost_sum += g.cost_sum;
        prev.verified_runs += g.verified_runs;
        prev.github_logins = [...new Set([...prev.github_logins, ...g.github_logins])];
        prev.first_at = prev.first_at < g.first_at ? prev.first_at : g.first_at;
        prev.last_at = prev.last_at > g.last_at ? prev.last_at : g.last_at;
      }
    }
  }

  const client = {
    async query(text, params = []) {
      db.log.push(text.trim().split(/\s+/)[0]);
      if (db.failOn && text === db.failOn) {
        db.failOn = null;
        throw new Error('boom');
      }
      if (text === 'begin') {
        db.snapshot = {
          rows: db.rows.map((r) => ({ ...r })),
          folds: new Map([...db.folds].map(([k, v]) => [k, { ...v }])),
          state: { ...db.state },
          deleted: db.deleted,
        };
        return { rows: [] };
      }
      if (text === 'commit') return { rows: [] };
      if (text === 'rollback') {
        db.rows = db.snapshot.rows;
        db.folds = db.snapshot.folds;
        db.state = db.snapshot.state;
        db.deleted = db.snapshot.deleted;
        return { rows: [] };
      }
      // One statement: delete the old public rows, aggregate the same rows into
      // the fold, and report the moved count.
      if (text === retention.FOLD_SQL) {
        const moved = publicOld(params[0]);
        foldIn(params[0]);
        db.rows = db.rows.filter((r) => r.private || !(r.at < params[0]));
        db.deleted += moved.length;
        return { rows: moved.length ? [{ moved: moved.length }] : [] };
      }
      if (text === retention.STATE_SQL) {
        db.state.folded_through = params[0];
        db.state.last_fold_at = params[1];
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${text}`);
    },
    release() {
      db.released += 1;
    },
  };
  return { db, connect: async () => client };
}

function aggregate(rows) {
  const groups = new Map();
  for (const r of rows) {
    const key = JSON.stringify([r.tool, r.model, r.effort]);
    const g = groups.get(key) || {
      tool: r.tool,
      model: r.model,
      effort: r.effort,
      runs: 0,
      first_try_pass: 0,
      anomaly_runs: 0,
      cost_runs: 0,
      total_cost_usd: 0,
      verified_runs: 0,
      github_logins: [],
      last_at: r.at.toISOString(),
    };
    g.runs += 1;
    if (r.outcome === 'pass' && r.rework === 0) g.first_try_pass += 1;
    if (r.anomaly) g.anomaly_runs += 1;
    if (r.cost_usd !== null && r.cost_usd !== undefined) {
      g.cost_runs += 1;
      g.total_cost_usd += Number(r.cost_usd);
    }
    if (r.verified) g.verified_runs += 1;
    for (const login of r.github_logins || []) {
      if (!g.github_logins.includes(login)) g.github_logins.push(login);
    }
    if (r.at.toISOString() > g.last_at) g.last_at = r.at.toISOString();
    groups.set(key, g);
  }
  return [...groups.values()];
}

function foldsAsRows(db) {
  return [...db.folds.values()].map((f) => ({ ...f, total_cost_usd: f.cost_sum }));
}

test('the retention window defaults to 24 months and takes a positive override', () => {
  assert.equal(retention.retentionDays({}), 730);
  assert.equal(retention.retentionDays({ ROOSTR_WEB_RETENTION_DAYS: '30' }), 30);
  assert.equal(retention.retentionDays({ ROOSTR_WEB_RETENTION_DAYS: ' 45 ' }), 45);
  assert.equal(retention.retentionDays({ ROOSTR_WEB_RETENTION_DAYS: '0' }), 730);
  assert.equal(retention.retentionDays({ ROOSTR_WEB_RETENTION_DAYS: 'nope' }), 730);
});

test('the cutoff sits exactly the window behind now', () => {
  assert.equal(retention.cutoffFor(NOW, 10).toISOString(), new Date(NOW - 10 * DAY).toISOString());
});

test('the daily guard is true first, false inside 24h, true after', () => {
  assert.equal(retention.dueForFold(null, NOW), true);
  assert.equal(retention.dueForFold(new Date(NOW - 23 * 60 * 60 * 1000), NOW), false);
  assert.equal(retention.dueForFold(new Date(NOW - 25 * 60 * 60 * 1000), NOW), true);
  assert.equal(retention.dueForFold('not a date', NOW), true);
});

test('a fold moves old public rows and leaves new and private rows alone', async () => {
  const old = row({ model: 'fold-me' });
  const fresh = row({ model: 'fresh', at: new Date(NOW - 10 * DAY) });
  const hidden = row({ model: 'hidden', private: true });
  const { db, connect } = fakeDb([old, fresh, hidden]);

  const result = await retention.foldOnce({ connect, nowMs: NOW, days: 730 });
  assert.equal(result.folded, 1);
  assert.equal(db.rows.length, 2);
  assert.deepEqual(
    db.rows.map((r) => r.model).sort(),
    ['fresh', 'hidden']
  );
  assert.equal(db.folds.size, 1);
  assert.equal(db.folds.get(JSON.stringify(['opencode', 'fold-me', 'low'])).runs, 1);
  assert.equal(db.state.last_fold_at.getTime(), NOW);
  assert.equal(db.released, 1);
  assert.deepEqual(db.log.slice(0, 2), ['begin', 'with']);
  assert.deepEqual(db.log.slice(-1), ['commit']);
});

test('the combined aggregate equals the same rows never folded', async () => {
  const rows = [
    row({ model: 'a', outcome: 'pass', rework: 0, verified: true, github_logins: ['ann'] }),
    row({ model: 'a', outcome: 'fail', anomaly: true, cost_usd: 0.5 }),
    row({ model: 'a', outcome: 'pass', rework: 2, cost_usd: null }),
    row({ model: 'b', outcome: 'pass', verified: true }),
    row({ model: 'b', at: new Date(NOW - 5 * DAY) }),
  ];
  const { db, connect } = fakeDb(rows);
  await retention.foldOnce({ connect, nowMs: NOW, days: 730 });

  const live = aggregate(db.rows.filter((r) => !r.private));
  const before = rank(aggregate(rows), { minRuns: 0 });
  const after = rank(live, { minRuns: 0, folds: foldsAsRows(db) });

  const shape = (result) =>
    result.rows.map((r) => [
      r.model,
      r.runs,
      r.firstTryPass,
      r.passRate,
      r.anomalyRuns,
      r.costPerPass,
      r.verifiedShare,
      r.githubLogins,
    ]);
  assert.deepEqual(shape(after), shape(before));
});

test('a second fold is a no-op and does not double the counters', async () => {
  const { db, connect } = fakeDb([row({ model: 'a' })]);
  const first = await retention.foldOnce({ connect, nowMs: NOW, days: 730 });
  assert.equal(first.folded, 1);
  const snapshot = JSON.stringify(foldsAsRows(db));

  const second = await retention.foldOnce({ connect, nowMs: NOW + DAY, days: 730 });
  assert.equal(second.folded, 0);
  assert.equal(second.skipped, true);
  assert.equal(JSON.stringify(foldsAsRows(db)), snapshot);
  assert.equal(db.rows.length, 0);
});

test('a failure rolls the whole fold back', async () => {
  const { db, connect } = fakeDb([row({ model: 'a' }), row({ model: 'a' })]);
  // Fail after the delete and insert, on the state write, so the rollback has
  // to undo the moved rows and the fold rows too.
  db.failOn = retention.STATE_SQL;
  await assert.rejects(() => retention.foldOnce({ connect, nowMs: NOW, days: 730 }), /boom/);
  assert.equal(db.rows.length, 2);
  assert.equal(db.folds.size, 0);
  assert.equal(db.deleted, 0);
  assert.equal(db.released, 1);
  assert.ok(db.log.includes('rollback'));
});

test('the daily job skips inside 24h and runs after it', async () => {
  let calls = 0;
  const store = {
    async lastFoldAt() {
      return new Date(NOW - 60 * 60 * 1000);
    },
    async foldOlderThan() {
      calls += 1;
      return { folded: 3, cutoff: 'x' };
    },
  };
  const skipped = await retention.runDailyFold(store, { nowMs: NOW });
  assert.equal(skipped.ran, false);
  assert.equal(calls, 0);

  store.lastFoldAt = async () => new Date(NOW - 25 * 60 * 60 * 1000);
  const ran = await retention.runDailyFold(store, { nowMs: NOW });
  assert.equal(ran.ran, true);
  assert.equal(ran.folded, 3);
  assert.equal(calls, 1);
});

test('a fold failure is returned, never thrown at the caller', async () => {
  const store = {
    async lastFoldAt() {
      return null;
    },
    async foldOlderThan() {
      throw new Error('db down');
    },
  };
  const result = await retention.runDailyFold(store, { nowMs: NOW });
  assert.equal(result.ran, false);
  assert.equal(result.error, 'db down');
});

test('a missing retention table is a returned error too', async () => {
  const store = {
    async lastFoldAt() {
      throw new Error('relation does not exist');
    },
    async foldOlderThan() {
      return {};
    },
  };
  const result = await retention.runDailyFold(store, { nowMs: NOW });
  assert.equal(result.ran, false);
  assert.match(result.error, /relation/);
});

test('combineWithFolds sums a split group back into one row', () => {
  const live = [
    { tool: 't', model: 'm', effort: 'low', runs: 2, first_try_pass: 1, anomaly_runs: 0, cost_runs: 2, total_cost_usd: 1, verified_runs: 1, last_at: '2026-11-20T00:00:00.000Z', github_logins: ['ann'] },
  ];
  const folds = [
    { tool: 't', model: 'm', effort: 'low', runs: 8, first_try_pass: 4, anomaly_runs: 2, cost_runs: 8, total_cost_usd: 4, verified_runs: 0, last_at: '2025-01-01T00:00:00.000Z' },
  ];
  const [merged] = combineWithFolds(live, folds);
  assert.equal(merged.runs, 10);
  assert.equal(merged.first_try_pass, 5);
  assert.equal(merged.anomaly_runs, 2);
  assert.equal(merged.total_cost_usd, 5);
  assert.equal(merged.last_at, '2026-11-20T00:00:00.000Z');
  assert.deepEqual(merged.github_logins, ['ann']);
});

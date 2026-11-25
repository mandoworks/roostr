'use strict';

// The fold is one delete-returning statement. These tests drive two clients
// against one shared store and interleave a concurrent writer at each side of
// the statement, so the count and the deleted rows have to come from the same
// `moved` set. Every scenario asserts the invariant the brief is about:
// sum of folds == rows deleted, and not one row lost or double counted.

const assert = require('node:assert/strict');
const { test } = require('node:test');

const retention = require('../lib/retention');

const NOW = Date.parse('2026-11-25T12:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
const CUTOFF = new Date(NOW - 730 * DAY);

let nextRow = 0;
function row(overrides = {}) {
  nextRow += 1;
  return {
    id: `row-${nextRow}`,
    key_id: 'key-1',
    tool: 'opencode',
    model: 'm',
    effort: 'low',
    outcome: 'pass',
    rework: 0,
    anomaly: false,
    cost_usd: 0.01,
    verified: false,
    github_logins: [],
    private: false,
    at: new Date(NOW - 800 * DAY),
    ...overrides,
  };
}

// A shared store behind as many clients as the test asks for. A transaction
// snapshots the state so a rollback is honest. Each statement applies to the
// shared state immediately; the interleavings below commit the concurrent
// writer before the other side reads, which is the READ COMMITTED case that
// matters. `onQuery` lets a test inject that writer at a named statement.
function raceDb(rows) {
  const db = {
    rows: rows.map((r) => ({ ...r })),
    folds: new Map(),
    deletedIds: new Set(),
    log: [],
    released: 0,
    onQuery: null,
    connections: 0,
  };
  const everSeen = new Map(rows.map((r) => [r.id, r]));

  function publicOld(cutoff) {
    return db.rows.filter((r) => !r.private && r.at < cutoff);
  }

  function foldIn(moved, cutoff) {
    const groups = new Map();
    for (const r of moved) {
      const key = JSON.stringify([r.tool, r.model, r.effort]);
      const g = groups.get(key) || {
        tool: r.tool,
        model: r.model,
        effort: r.effort,
        runs: 0,
        first_try_pass: 0,
        anomaly_runs: 0,
        cost_runs: 0,
        cost_passes: 0,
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
        if (r.outcome === 'pass' && r.rework === 0) g.cost_passes += 1;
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
        prev.cost_passes += g.cost_passes;
        prev.cost_sum += g.cost_sum;
        prev.verified_runs += g.verified_runs;
        prev.github_logins = [...new Set([...prev.github_logins, ...g.github_logins])];
        prev.first_at = prev.first_at < g.first_at ? prev.first_at : g.first_at;
        prev.last_at = prev.last_at > g.last_at ? prev.last_at : g.last_at;
      }
    }
  }

  async function connect() {
    db.connections += 1;
    const name = `c${db.connections}`;
    let snapshot = null;
    const client = {
      async query(text, params = []) {
        if (db.onQuery) await db.onQuery({ name, text, params });
        db.log.push(`${name}:${text.trim().split(/\s+/)[0]}`);
        if (text === 'begin') {
          snapshot = {
            rows: db.rows.map((r) => ({ ...r })),
            folds: new Map([...db.folds].map(([k, v]) => [k, { ...v }])),
            deletedIds: new Set(db.deletedIds),
          };
          return { rows: [] };
        }
        if (text === 'commit') {
          snapshot = null;
          return { rows: [] };
        }
        if (text === 'rollback') {
          db.rows = snapshot.rows;
          db.folds = snapshot.folds;
          db.deletedIds = snapshot.deletedIds;
          snapshot = null;
          return { rows: [] };
        }
        // The single guarded statement under test. The rows it removes are the
        // exact rows it aggregates and reports.
        if (text === retention.FOLD_SQL) {
          const moved = publicOld(params[0]);
          foldIn(moved, params[0]);
          const ids = new Set(moved.map((r) => r.id));
          db.rows = db.rows.filter((r) => !ids.has(r.id));
          for (const id of ids) db.deletedIds.add(id);
          return { rows: moved.length ? [{ moved: moved.length }] : [] };
        }
        if (text === retention.STATE_SQL) return { rows: [] };
        // Test-only writer.
        if (text === 'insert into contributions') {
          db.rows.push({ ...params[0] });
          everSeen.set(params[0].id, params[0]);
          return { rows: [] };
        }
        throw new Error(`unexpected query: ${text}`);
      },
      release() {
        db.released += 1;
      },
    };
    return client;
  }

  function foldTotal() {
    let n = 0;
    for (const g of db.folds.values()) n += g.runs;
    return n;
  }

  // Every id is either live or deleted, never both, and the fold rows account
  // for every deleted id exactly once. Private rows are never deleted.
  function assertNoLoss() {
    const live = new Set(db.rows.map((r) => r.id));
    for (const id of live) {
      assert.equal(db.deletedIds.has(id), false, `${id} is live and deleted`);
    }
    for (const id of db.deletedIds) {
      assert.equal(everSeen.get(id).private, false, `${id} is private and was deleted`);
    }
    for (const r of everSeen.values()) {
      assert.ok(live.has(r.id) || db.deletedIds.has(r.id), `${r.id} was lost`);
    }
    assert.equal(foldTotal(), db.deletedIds.size, 'fold runs and deleted rows diverged');
  }

  return { db, connect, foldTotal, assertNoLoss };
}

function writerOnce(db, connect, when, name) {
  let fired = false;
  db.onQuery = async ({ name: who, text }) => {
    if (fired || who !== 'c1' || text !== when) return;
    fired = true;
    const writer = await connect();
    await writer.query('insert into contributions', [name]);
    await writer.query('commit');
    writer.release();
  };
}

test('a row committed between begin and the fold statement is folded, not lost', async () => {
  const originals = [row({ model: 'm' }), row({ model: 'm' })];
  const hidden = row({ model: 'hidden', private: true });
  const fresh = row({ model: 'fresh', at: new Date(NOW - 10 * DAY) });
  const { db, connect, foldTotal, assertNoLoss } = raceDb([...originals, hidden, fresh]);

  const racer = row({ model: 'racer', cost_usd: 0.25 });
  writerOnce(db, connect, retention.FOLD_SQL, racer);

  const result = await retention.foldOnce({ connect, nowMs: NOW, days: 730 });

  assert.equal(result.folded, 3, 'the late committed row is part of the delete');
  assert.equal(result.folded, db.deletedIds.size, 'runs folded must equal rows deleted');
  assert.equal(foldTotal(), db.deletedIds.size);
  assertNoLoss();
  assert.equal(db.rows.length, 2);
  assert.deepEqual(db.rows.map((r) => r.id).sort(), [hidden.id, fresh.id].sort());
  assert.equal(db.folds.get(JSON.stringify(['opencode', 'racer', 'low'])).runs, 1);
});

test('a row committed after the fold statement survives and is folded next run', async () => {
  const originals = [row({ model: 'm' }), row({ model: 'm' })];
  const { db, connect, foldTotal, assertNoLoss } = raceDb(originals);

  const racer = row({ model: 'racer' });
  writerOnce(db, connect, retention.STATE_SQL, racer);

  const first = await retention.foldOnce({ connect, nowMs: NOW, days: 730 });
  assert.equal(first.folded, 2);
  assert.equal(first.folded, db.deletedIds.size);
  assert.deepEqual(db.rows.map((r) => r.id), [racer.id], 'the late row must stay live');

  const second = await retention.foldOnce({ connect, nowMs: NOW, days: 730 });
  assert.equal(second.folded, 1);
  assert.equal(second.skipped, false);
  assert.equal(db.rows.length, 0);
  assert.equal(first.folded + second.folded, 3);
  assert.equal(foldTotal(), db.deletedIds.size);
  assertNoLoss();
});

test('two folds racing neither double count nor lose a row', async () => {
  const originals = [row({ model: 'm' }), row({ model: 'm' }), row({ model: 'm' })];
  const { db, connect, foldTotal, assertNoLoss } = raceDb(originals);

  let fired = false;
  let nested = null;
  db.onQuery = async ({ name, text }) => {
    if (fired || name !== 'c1' || text !== retention.FOLD_SQL) return;
    fired = true;
    // The second fold runs to completion while the first is inside its own
    // statement, so the two deletes overlap on the same rows.
    nested = await retention.foldOnce({ connect, nowMs: NOW, days: 730 });
  };

  const outer = await retention.foldOnce({ connect, nowMs: NOW, days: 730 });

  assert.equal(outer.folded + nested.folded, 3, 'the two runs split the rows, not repeat them');
  assert.equal(db.rows.length, 0, 'every old row left the live table');
  assert.equal(foldTotal(), 3);
  assert.equal(db.deletedIds.size, 3);
  assertNoLoss();
});

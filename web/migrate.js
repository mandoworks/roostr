'use strict';
// Ordered, transactional schema migration. The files are idempotent, but the
// version row is what makes a half-applied deploy visible and what refuses a
// database newer than the code.
const fs = require('fs');
const path = require('path');

const KNOWN_VERSION = 8;

function migrations(dir = __dirname) {
  return fs.readdirSync(dir)
    .map((name) => /^schema(?:-v(\d+))?\.sql$/.exec(name))
    .filter(Boolean)
    .map((m) => ({ version: m[1] ? Number(m[1]) : 1, file: path.join(dir, m[0]) }))
    .sort((a, b) => a.version - b.version);
}

async function currentVersion(pool) {
  await pool.query('create table if not exists schema_version (id int primary key check (id = 1), version int not null)');
  const { rows } = await pool.query('select version from schema_version where id = 1');
  return rows[0] ? rows[0].version : 0;
}

// A database migrated by hand has no version row. Probe the objects each file
// creates, so the first boot records the truth instead of replaying DDL the app
// role may not own.
async function detectVersion(pool) {
  const probes = [
    [8, `select 1 from information_schema.columns where table_schema='public' and table_name='contributions' and column_name='cost_source'`],
    [7, `select 1 from information_schema.tables where table_schema='public' and table_name='contribution_skills'`],
    [6, `select 1 from information_schema.columns where table_schema='public' and table_name='model_folds' and column_name='cost_passes'`],
    [5, `select 1 from information_schema.columns where table_schema='public' and table_name='public_contributions' and column_name='kind'`],
    [4, `select 1 from information_schema.columns where table_schema='public' and table_name='contributions' and column_name='task_label'`],
    [3, `select 1 from information_schema.tables where table_schema='public' and table_name='model_folds'`],
    [2, `select 1 from information_schema.tables where table_schema='public' and table_name='users'`],
    [1, `select 1 from information_schema.tables where table_schema='public' and table_name='contributions'`],
  ];
  for (const [version, sql] of probes) {
    const { rows } = await pool.query(sql);
    if (rows.length) return version;
  }
  return 0;
}

async function migrate(pool, { dir = __dirname, known = KNOWN_VERSION, log = () => {} } = {}) {
  let have = await currentVersion(pool);
  if (have > known) throw new Error(`database schema v${have} is newer than this code (v${known})`);
  if (have === 0) {
    have = await detectVersion(pool);
    if (have > 0) {
      await pool.query(
        `insert into schema_version (id, version) values (1, $1)
         on conflict (id) do update set version = excluded.version`,
        [have]
      );
      log(`recorded existing schema v${have}`);
    }
  }
  let version = have;
  for (const m of migrations(dir)) {
    if (m.version <= version) continue;
    const sql = fs.readFileSync(m.file, 'utf8')
      .replace(/^\s*begin\s*;\s*$/gim, '')
      .replace(/^\s*commit\s*;\s*$/gim, '');
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query(sql);
      await client.query(
        `insert into schema_version (id, version) values (1, $1)
         on conflict (id) do update set version = excluded.version`,
        [m.version]
      );
      await client.query('commit');
      version = m.version;
      log(`applied schema v${m.version}`);
    } catch (err) {
      try { await client.query('rollback'); } catch { /* already broken */ }
      throw new Error(`schema v${m.version} failed: ${err.message}. A restored database is owned by the dumping role; apply web/schema-*.sql as that owner, then restart.`);
    } finally {
      client.release();
    }
  }
  return version;
}

async function ensure(pool, options = {}) {
  const version = await migrate(pool, options);
  if (version < KNOWN_VERSION) {
    throw new Error(`schema is v${version}, code needs v${KNOWN_VERSION}`);
  }
  return version;
}

module.exports = { KNOWN_VERSION, migrations, currentVersion, detectVersion, migrate, ensure };

-- Public leaderboard schema v3: retention folds and an optional GitHub link.
--
-- Apply after schema.sql and schema-v2.sql with:
--   psql "$ROOSTR_WEB_DB_URL" -f web/schema-v3.sql
-- Every statement is idempotent, so the file can be re-run.
--
-- Nothing here stores a prompt, diff or file content. Folds keep only the same
-- counters the leaderboard aggregates: no task hash, no tokens, no ids.

begin;

-- Optional GitHub login. Null means never linked, so the leaderboard can omit
-- it entirely. The shape check matches the app regex; the app is the real gate.
alter table users add column if not exists github_login text
  check (github_login is null or github_login ~ '^[A-Za-z0-9-]{1,39}$');

-- Rows older than the retention window move here, per tool/model/effort, and
-- leave `contributions`. The counters are the ones the aggregate needs, so a
-- rate computed over live plus folded rows is the same as over the rows before
-- the fold. `folded_through` records which cutoff last touched the row.
-- `github_logins` is a snapshot so a folded key keeps its link.
create table if not exists model_folds (
  tool text not null,
  model text not null,
  effort text not null,
  runs integer not null default 0 check (runs >= 0),
  first_try_pass integer not null default 0 check (first_try_pass >= 0),
  anomaly_runs integer not null default 0 check (anomaly_runs >= 0),
  cost_runs integer not null default 0 check (cost_runs >= 0),
  cost_sum numeric(14, 6) not null default 0 check (cost_sum >= 0),
  verified_runs integer not null default 0 check (verified_runs >= 0),
  github_logins text[] not null default '{}',
  first_at timestamptz,
  last_at timestamptz,
  folded_through timestamptz not null,
  primary key (tool, model, effort)
);

-- One row. `last_fold_at` drives the 24h guard and `folded_through` is the
-- newest cutoff that was committed.
create table if not exists retention_state (
  id smallint primary key default 1 check (id = 1),
  folded_through timestamptz,
  last_fold_at timestamptz
);

insert into retention_state (id) values (1) on conflict (id) do nothing;

-- v3 shipped before the array was added; keep an existing table in step.
alter table model_folds add column if not exists github_logins text[] not null default '{}';

-- The fold scans the public rows by age. The plain `at` index also works, but
-- this one skips private rows, which are never folded.
create index if not exists contributions_public_at_idx
  on contributions (at)
  where not private;

commit;

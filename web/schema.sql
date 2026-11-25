-- Public leaderboard schema v1.
--
-- Only run metrics live here. No prompt, diff or file content.
-- Apply with: psql "$ROOSTR_WEB_DB_URL" -f web/schema.sql
--
-- `keys` is a trust-on-first-use row: the first accepted upload creates it.
-- The key id is generated locally by the client, and the handle is derived from
-- it so the id itself never has to be shown. secret_hash records a verifier for
-- the key (sha256 of the id in v1) and `verified` is reserved for the account
-- work that arrives after v1.

begin;

-- Readable, base32-ish, never the raw id. Crockford's alphabet minus the
-- lookalikes i, l, o and u. md5 keeps it dependency free and immutable.
create or replace function roostr_key_handle(uid uuid)
returns text
language sql
immutable
as $$
  select substr(h, 1, 4) || '-' || substr(h, 5, 4)
  from (
    select string_agg(
      substr(
        '0123456789abcdefghjkmnpqrstvwxyz',
        (('x' || substr(m, i * 2 - 1, 2))::bit(8)::int % 32) + 1,
        1
      ),
      '' order by i
    ) as h
    from generate_series(1, 8) as i
    cross join (
      select md5(uid::text) || md5('roostr:' || uid::text) as m
    ) seed
  ) derived;
$$;

create table if not exists keys (
  id uuid primary key,
  secret_hash bytea not null,
  handle text generated always as (roostr_key_handle(id)) stored unique,
  display_name text,
  verified boolean not null default false,
  created_at timestamptz not null default now(),
  last_at timestamptz
);

create table if not exists contributions (
  id uuid not null,
  key_id uuid not null references keys (id) on delete cascade,
  at timestamptz not null,
  host text,
  tool text not null,
  model text not null,
  effort text not null,
  kind text,
  outcome text not null check (outcome in ('pass', 'fail', 'blocked')),
  rework integer not null default 0 check (rework >= 0),
  duration_ms integer check (duration_ms >= 0),
  cost_usd numeric(12, 6) check (cost_usd >= 0),
  task_hash text,
  tokens jsonb,
  source text,
  private boolean not null default false,
  anomaly boolean not null default false,
  created_at timestamptz not null default now(),
  primary key (key_id, id)
);

-- The leaderboard groups on this triple and windows on `at`.
create index if not exists contributions_tool_model_effort_idx
  on contributions (tool, model, effort);
create index if not exists contributions_at_idx on contributions (at desc);
-- The daily cap counts one key's rows since UTC midnight.
create index if not exists contributions_key_created_idx
  on contributions (key_id, created_at);

create table if not exists delete_requests (
  id uuid primary key default gen_random_uuid(),
  key_id uuid not null references keys (id) on delete cascade,
  reason text,
  requested_at timestamptz not null default now(),
  completed_at timestamptz
);

create index if not exists delete_requests_pending_idx
  on delete_requests (requested_at)
  where completed_at is null;

-- Public aggregates read this view: private rows never appear.
create or replace view public_contributions as
  select
    c.key_id,
    c.id,
    c.at,
    c.tool,
    c.model,
    c.effort,
    c.outcome,
    c.rework,
    c.cost_usd,
    c.anomaly,
    k.verified
  from contributions c
  join keys k on k.id = c.key_id
  where not c.private;

commit;

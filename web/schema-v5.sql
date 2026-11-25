-- Public leaderboard schema v5: pattern-analysis columns on the public view.
--
-- Apply after schema.sql, schema-v2.sql and schema-v3.sql with:
--   psql "$ROOSTR_WEB_DB_URL" -f web/schema-v5.sql
-- Every statement is idempotent, so the file can be re-run.
--
-- Patterns group on (tool, model, effort, kind) and need the duration median.
-- `kind` and `duration_ms` already exist on `contributions`; the public view
-- simply did not expose them. Adding columns at the end keeps `create or
-- replace view` valid. Nothing here stores a prompt, diff or file content.

begin;

-- Re-declared with the two pattern columns at the end. Private rows never
-- appear, exactly as before.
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
    k.verified,
    c.kind,
    c.duration_ms
  from contributions c
  join keys k on k.id = c.key_id
  where not c.private;

-- The pattern aggregate filters on any of the three dimensions and groups on
-- the fourth. The empty-string fold keeps an unlabelled kind a bucket of its
-- own instead of mixing it with labelled kinds.
create index if not exists contributions_pattern_idx
  on contributions (tool, model, effort, coalesce(kind, ''), at)
  where not private;

-- One narrow read surface for the aggregate, so the server never needs to join
-- `keys` itself.
create or replace view public_pattern_rows as
  select
    tool,
    model,
    effort,
    kind,
    at,
    outcome,
    rework,
    cost_usd,
    duration_ms,
    anomaly,
    id
  from public_contributions;

commit;

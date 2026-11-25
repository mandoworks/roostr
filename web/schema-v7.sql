-- Public leaderboard schema v7: attached skills on a contribution.
--
-- Apply after schema.sql through schema-v6.sql with:
--   psql "$ROOSTR_WEB_DB_URL" -f web/schema-v7.sql
-- Every statement is idempotent, so the file can be re-run.
--
-- A skill is the name and the sha256 of its reviewed SKILL.md, never the file
-- body. `read` records compliance: whether the worker log mentioned the pointer
-- within two minutes of the spawn. An unknown name is stored as sent; ingest
-- never rejects an envelope because of a skill.
--
-- `contributions` is keyed on (key_id, id), so the skill row carries both to
-- keep the foreign key exact.

begin;

create table if not exists contribution_skills (
  key_id uuid not null,
  contribution_id uuid not null,
  name text not null check (name ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  hash text not null check (hash ~ '^[0-9a-f]{64}$'),
  read boolean not null default false,
  primary key (key_id, contribution_id, name),
  foreign key (key_id, contribution_id)
    references contributions (key_id, id) on delete cascade
);

-- The skill page reads one name across every public row, newest first.
create index if not exists contribution_skills_name_idx
  on contribution_skills (name, contribution_id);
create index if not exists contribution_skills_contribution_idx
  on contribution_skills (key_id, contribution_id);

-- Re-declared only to expose task_label to the skill page; the columns already
-- existed. The skill page needs the label and the outcome side by side.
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
    c.duration_ms,
    c.task_label
  from contributions c
  join keys k on k.id = c.key_id
  where not c.private;

-- A narrow read surface for the page and JSON twin. The join to the public
-- view keeps private rows out without repeating the predicate at every call.
create or replace view public_contribution_skills as
  select
    cs.name,
    cs.hash,
    cs.read,
    pc.key_id,
    pc.id,
    pc.at,
    pc.tool,
    pc.model,
    pc.effort,
    pc.kind,
    pc.outcome,
    pc.rework,
    pc.cost_usd,
    pc.duration_ms,
    pc.anomaly,
    pc.verified,
    pc.task_label
  from contribution_skills cs
  join public_contributions pc on pc.key_id = cs.key_id and pc.id = cs.contribution_id;

commit;

-- Grant the app role access to the new objects. A restore runs with
-- --no-owner, so objects come back owned by the dumping role and the grants
-- have to be reapplied here and in scripts/restore-web.sh.
grant select, insert, update, delete on contribution_skills to roostr_web_app;
grant select on public_contribution_skills to roostr_web_app;

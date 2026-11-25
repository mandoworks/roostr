-- Public leaderboard schema v8: where a cost figure came from.
--
-- Apply after schema.sql through schema-v7.sql with:
--   psql "$ROOSTR_WEB_DB_URL" -f web/schema-v9.sql
-- Every statement is idempotent, so the file can be re-run.
--
-- `cost_source` is the provenance of `cost_usd`: `measured` when the agent
-- reported the figure itself, `estimated` when roostr priced tokens with the
-- offline catalog, and `n/a` when the client explicitly had no cost to report.
-- A row from an older client, or one whose value ingest dropped, stays null and
-- the page renders it as `unknown`. There is no default: a default would claim
-- a provenance the row never had.
--
-- The column is nullable and additive, so an existing row keeps working and a
-- database migrated by hand is still detected by the column probe in migrate.js.

begin;

alter table contributions
  add column if not exists cost_source text;

alter table contributions
  drop constraint if exists contributions_cost_source_check;

alter table contributions
  add constraint contributions_cost_source_check
  check (cost_source is null or cost_source in ('measured', 'estimated', 'n/a'));

commit;

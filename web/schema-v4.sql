-- Public leaderboard schema v4: the optional one-line task label.
--
-- Apply after schema.sql, schema-v2.sql and schema-v3.sql with:
--   psql "$ROOSTR_WEB_DB_URL" -f web/schema-v4.sql
-- Every statement is idempotent, so the file can be re-run.
--
-- The label is the first 80 characters of the title prefix a client chooses to
-- share, never the prompt body. It is nullable so a client with labels off sends
-- no label at all and every existing row stays valid.

begin;

alter table contributions add column if not exists task_label text
  check (task_label is null or char_length(task_label) <= 80);

commit;

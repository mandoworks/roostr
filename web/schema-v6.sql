-- v6: costed first-try passes, so cost per pass divides by the passes that
-- actually have a cost instead of every pass.
begin;
alter table model_folds add column if not exists cost_passes integer not null default 0;
commit;

-- "Run now" on the dashboard's Checker page can start the Question checker Action on GitHub
-- right away (engine/github.js), instead of leaving the run for the Action's hourly look.
-- dispatched_at is when GitHub last accepted that request for a waiting run: the dashboard shows
-- it, and a waiting run isn't started again within two minutes of it.
alter table checker_runs add column if not exists dispatched_at timestamptz;

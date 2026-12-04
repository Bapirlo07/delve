-- Runs of the question checker, so the admin dashboard can show them and ask for one.
-- A run asked for from the dashboard waits as 'queued' until the Question checker Action picks it
-- up (hourly); the daily scheduled run is recorded here too. A run takes minutes, longer than the
-- admin function may take, which is why the dashboard queues it instead of running it.
create table checker_runs (
  id bigint generated always as identity primary key,
  status job_status not null default 'queued',
  trigger text not null default 'schedule' check (trigger in ('schedule', 'dashboard')),
  requested_by uuid,
  result jsonb,
  error text,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);
create index checker_runs_queue_idx on checker_runs (status, created_at) where status in ('queued', 'running');

-- Server only: the dashboard reads runs through the admin function.
alter table checker_runs enable row level security;

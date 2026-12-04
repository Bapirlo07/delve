-- Rate limits for the server functions: a fixed window per key (a player and a function).
-- Only the server functions touch this table; row-level security with no policies keeps
-- players out of it.
--
-- limits settings (scoring_config 'limits'), requests per window per signed-in user:
--   raid_per_window:  the game checks in about once a second while in a Raid, plus answers
--   admin_per_window: dashboard requests
--   window_seconds:   the window length
create table rate_limits (
  key text primary key check (char_length(key) <= 120),
  window_start timestamptz not null,
  hits integer not null default 0
);
alter table rate_limits enable row level security;
revoke all on rate_limits from anon, authenticated;

insert into scoring_config (key, value) values
  ('limits', '{"raid_per_window": 240, "admin_per_window": 300, "window_seconds": 60}')
on conflict (key) do nothing;

-- Counts one request for `k` and returns how many it has made in the current window. One
-- statement, so two requests at the same moment can never both see the old count.
create function hit_rate_limit(k text, window_seconds integer) returns integer
language sql volatile security definer set search_path = public as $$
  insert into rate_limits as r (key, window_start, hits)
  values (k, to_timestamp(floor(extract(epoch from now()) / window_seconds) * window_seconds), 1)
  on conflict (key) do update
    set hits = case when r.window_start = excluded.window_start then r.hits + 1 else 1 end,
        window_start = excluded.window_start
  returning hits;
$$;
revoke execute on function hit_rate_limit(text, integer) from public, anon, authenticated;

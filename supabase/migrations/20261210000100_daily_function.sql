-- The daily server function (supabase/functions/daily): its own per-player request limit.
-- A day is seven answers plus loading the prompts, so 120 a minute only stops abuse.
update scoring_config set value = value || '{"daily_per_window": 120}' where key = 'limits';

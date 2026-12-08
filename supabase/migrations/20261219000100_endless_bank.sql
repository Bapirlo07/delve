-- The endless delve asks from the approved question bank through the daily function
-- (engine/endless.js). Nothing here changes player data.
--
--   - its own per-player request limit: a run sends one request an answer and one for every
--     dozen questions, so 40 a minute is out of a player's reach and only stops a script
--   - an index for the nightly deletion of endless answers older than 90 days (engine/privacy.js)
update scoring_config set value = value || '{"endless_per_window": 40}' where key = 'limits';

create index if not exists player_submissions_practice_idx on player_submissions (submitted_at)
  where context = 'practice';

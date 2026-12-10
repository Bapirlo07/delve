-- The endless delve asks from the approved question bank through the daily function
-- (engine/endless.js). Nothing here changes player data.
--
--   - its own per-player request limit: a run sends one request an answer and one for every
--     dozen questions, so 40 a minute is out of a player's reach and only stops a script
--   - an index for the nightly deletion of endless answers older than 90 days (engine/privacy.js)
--   - an index for whether a Raid has played a question through to its reveal: an endless delve
--     asks only questions a daily or a revealed Raid round has asked
update scoring_config set value = value || '{"endless_per_window": 40}' where key = 'limits';

create index if not exists player_submissions_practice_idx on player_submissions (submitted_at)
  where context = 'practice';

create index if not exists raid_rounds_revealed_question_idx on raid_rounds (question_id)
  where revealed_at is not null;

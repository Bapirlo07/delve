-- Answer validation settings.

-- Whether "Beagles" may count for "Beagle" on this question. On by default; switch it off for
-- questions where a plural would be a different answer.
alter table questions add column match_plurals boolean not null default true;

-- crowd_min_players: a wrong answer given by this many different players is flagged for review,
--                    even if it looks nothing like a known answer.
-- max_answer_length: longer submissions are refused before any lookup.
insert into scoring_config (key, value) values
  ('validation', '{"crowd_min_players": 3, "max_answer_length": 80}');

-- default_tier: the tier for an answer stored without one (1 = Silver), so untiered answers
--               don't silently score as the most common.
update scoring_config set value = value || '{"default_tier": 1}' where key = 'tiers';
-- grace_seconds: raid answers arriving this long after the round's end still count, to allow
--                for network delay.
update scoring_config set value = value || '{"grace_seconds": 2}' where key = 'raid';

-- Finds how many players typed the same unmatched text for a question.
create index player_submissions_unmatched_idx on player_submissions (question_id, normalized)
  where outcome in ('incorrect', 'unrecognised');

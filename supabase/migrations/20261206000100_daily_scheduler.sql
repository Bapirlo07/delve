-- Daily scheduler settings.
-- max_per_category:      at most this many questions from one category in a day
-- difficulty_mix:        how many easy, medium and hard questions a day aims for
-- variant_cooldown_days: a close variant of a recently used question waits this long
update scoring_config
   set value = value || '{"max_per_category": 2, "difficulty_mix": [2, 3, 2], "variant_cooldown_days": 14}'
 where key = 'daily';

-- How each day was put together: which rules had to be relaxed, if any.
alter table daily_challenges add column selection jsonb not null default '{}';

create index question_usage_day_idx on question_usage (used_on);

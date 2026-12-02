-- Rarity settings.
-- prior_weights: how much each provisional tier (Copper, Silver, Gold, Relic) weighs in the prior
--                that smooths small samples. A Copper answer is expected to be about 8 times as
--                common as a Gold one until real players say otherwise.
update scoring_config set value = value || '{"prior_weights": [8, 3, 1, 0.3]}' where key = 'rarity';

-- Counting players per answer over the rolling window.
create index player_submissions_rarity_idx on player_submissions (question_id, player_id, submitted_at)
  where outcome = 'correct';

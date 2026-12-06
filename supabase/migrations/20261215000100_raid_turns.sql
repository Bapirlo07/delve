-- Raid 2.0: players take turns around one campfire.
--
-- Each round has one question and one shared clock (60 seconds by default). The players answer
-- one at a time, in an order that cycles until the clock runs out; each turn is one answer. A
-- correct answer scores its tier (at most 100 points a round per player, the same answer never
-- twice), a wrong one costs a heart, a repeat of your own answer costs nothing. The host chooses
-- 1 to 10 hearts or unlimited. A player with no hearts left is out of the turn order but stays
-- at the fire, keeping their steps. Everything is decided by the server.

-- A player now answers several times in a round, so the one-answer-per-round rule goes. The
-- server serialises a room's turns on the round row, so two answers can't land in one turn.
drop index if exists player_submissions_raid_once;

-- The turn order for the round (the players still in, starting one further along each round),
-- whose turn it is and since when. turn_no counts the turns taken this round.
alter table raid_rounds add column turn_order uuid[] not null default '{}';
alter table raid_rounds add column turn_player_id uuid;
alter table raid_rounds add column turn_started_at timestamptz;
alter table raid_rounds add column turn_no integer not null default 0;

-- The round in which a player ran out of hearts (for the final table).
alter table raid_participants add column eliminated_round smallint;

-- Hearts may now go up to 10; null lives_left (after the start) means unlimited.
alter table raid_participants drop constraint if exists raid_participants_lives_left_check;
alter table raid_participants add constraint raid_participants_lives_left_check check (lives_left between 0 and 10);

--   seconds:       the shared clock of a round
--   turn_seconds:  a turn nobody uses passes on after this long (no heart lost), so one idle
--                  player can't hold the whole round
--   reveal_seconds: how long a round's results stay up (the host can continue sooner)
--   round_points:  the most rarity points one player can earn in a round
update scoring_config set value = value || '{"seconds": 60, "turn_seconds": 20, "reveal_seconds": 12, "round_points": 100}'
 where key = 'raid';

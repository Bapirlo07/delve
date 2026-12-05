-- Lives in Raids. The host chooses how many each player gets (1 to 5, 3 by default) in the
-- lobby; it is stored in the room's settings and copied to every player when the Raid starts.
-- A round in which a player scores nothing (a wrong answer or no answer) costs one life. A
-- player with no lives left watches the rest of the Raid without answering, and keeps the steps
-- they have.
alter table raid_participants add column lives_left smallint check (lives_left >= 0);

update scoring_config set value = value || '{"lives": 3}' where key = 'raid' and not value ? 'lives';

-- Which Raid a 'raid' use of a question belongs to. A Raid chooses all its questions at the start;
-- when it ends early (everyone out of lives, everyone gone, or idle), the questions of rounds that
-- never opened weren't played, and their uses are removed so the daily challenge can have them.
alter table question_usage add column raid_room_id uuid references raid_rooms (id) on delete set null;
create index question_usage_raid_room_idx on question_usage (raid_room_id) where raid_room_id is not null;

-- Raid Mode: rooms of 2 to 8 players answering the same prompts on one server timer.
--
-- raid settings (scoring_config 'raid'):
--   rounds:            prompts per Raid (at most 7, so a Raid never goes past 700 steps)
--   countdown_seconds: time between a round being opened and its timer starting, so every
--                      client has the prompt before the clock runs
--   reveal_seconds:    how long the results of a round stay up before the next one opens
--   lobby_minutes:     a lobby none of its players has checked in on for this long is closed
--   idle_minutes:      a Raid with no round opened within this time is closed
--   stale_seconds:     a player whose game hasn't checked in for this long shows as disconnected
update scoring_config set value = value || '{"rounds": 7, "countdown_seconds": 3, "reveal_seconds": 8, "lobby_minutes": 10, "idle_minutes": 15, "stale_seconds": 15}'
 where key = 'raid';

-- When the player's game last checked in. Players who stop checking in show as disconnected but
-- stay in the Raid: their unanswered rounds score nothing, and they carry on if they come back.
alter table raid_participants add column last_seen_at timestamptz not null default now();

-- The Lone Find bonus is kept apart from the rarity points: total_points is the depth reached
-- (at most 100 per round), bonus_points the Lone Finds on top.
alter table raid_participants add column bonus_points integer not null default 0 check (bonus_points >= 0);

-- The questions a Raid plays, chosen when it starts, so every round is fixed from the outset.
-- A table of its own that players can't read, so nobody sees a prompt before its round opens.
create table raid_room_questions (
  room_id uuid not null references raid_rooms (id) on delete cascade,
  position smallint not null check (position between 1 and 7),
  question_id uuid not null references questions (id),
  primary key (room_id, position)
);
alter table raid_room_questions enable row level security;
create policy "admins manage raid_room_questions" on raid_room_questions for all to authenticated using (is_admin()) with check (is_admin());
revoke all on raid_room_questions from anon;

-- A question played in a Raid isn't put in a daily challenge for this many days, since the
-- Raid's reveal showed its answers. Relaxed with the cooldown if the bank runs short.
update scoring_config set value = value || '{"raid_cooldown_days": 7}' where key = 'daily';

-- Bumped on every change to the room, its players or its rounds, so clients subscribed to the
-- room row (Supabase Realtime) know to fetch the new state.
alter table raid_rooms add column version integer not null default 0;
alter table raid_rooms add column updated_at timestamptz not null default now();

create index raid_participants_player_idx on raid_participants (player_id) where left_at is null;
create index raid_rooms_status_idx on raid_rooms (status, updated_at) where status in ('lobby', 'playing');
create index question_usage_raid_idx on question_usage (used_on, question_id) where context = 'raid';
create index player_submissions_raid_round_idx on player_submissions (raid_round_id) where context = 'raid';

-- Players can see the room they are in, and who else is in it. Everything else (prompts,
-- answers, scoring) comes from the raid server function, never straight from the tables.
create function is_raid_member(room uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from raid_participants where room_id = room and player_id = auth.uid() and left_at is null);
$$;

create policy "members read their raid room" on raid_rooms for select to authenticated using (is_raid_member(id));
create policy "members read their raid players" on raid_participants for select to authenticated using (is_raid_member(room_id));

-- Players' games watch their room row through Supabase Realtime and fetch the new state when its
-- version changes. (Only on Supabase: local test databases have no such publication.)
do $$ begin
  -- A publication covering every table already includes this one, and can't take a single table.
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime' and not puballtables) then
    alter publication supabase_realtime add table raid_rooms;
  end if;
end $$;

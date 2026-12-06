-- Privacy: "Delete my data" in the game's Settings, and a nightly clean-up of old player data
-- (engine/privacy.js; privacy.html explains both to players).
--
-- Nothing here changes data. These indexes keep the nightly clean-up and a player's delete
-- request quick as the tables grow:
--   - answers whose typed text is still there (their text is removed after 90 days)
--   - Raid players still under their own name (names are replaced a day after the Raid ends)
--   - Raids whose "Raid again" note still names who started the next one
--   - every Raid a player was in or hosted, found when they delete their data

create index if not exists player_submissions_text_idx on player_submissions (submitted_at)
  where raw_text <> '' or normalized <> '';
create index if not exists raid_participants_named_idx on raid_participants (room_id)
  where display_name <> 'Delver';
create index if not exists raid_rooms_next_by_idx on raid_rooms (finished_at)
  where (settings->'next'->>'by') is not null;
create index if not exists raid_participants_player_all_idx on raid_participants (player_id);
create index if not exists raid_rooms_host_idx on raid_rooms (host_id);

// What Delve keeps about players, and for how long (privacy.html says the same in plain words).
//
//   deletePlayerData   "Delete my data" in the game's Settings. The player leaves any Raid still
//                      open, their daily and practice answers are deleted, their part in past
//                      Raids is kept for the other players' results but no longer leads back to
//                      them (a new random id per Raid, the name "Delver", no answer text), their
//                      rate-limit counters go, and so does their anonymous account.
//   cleanUpPlayerData  Run every night by tools/refresh-rarity.mjs. Typed answer text is removed
//                      after TEXT_DAYS (rarity and the dashboard's missed answers look back that
//                      far), and Raid names a day after the Raid ends. Scores stay: every answer
//                      keeps its outcome, tier and points, so a player's score for each day can
//                      still be added up (Guilds and streaks need them).

import { leaveRoom } from './raid.js';

export const TEXT_DAYS = 90;
export const RAID_NAME_HOURS = 24;
export const ANON_NAME = 'Delver';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCOPES = ['daily', 'raid', 'admin'];

export async function deletePlayerData(db, playerId) {
  if (!UUID.test(String(playerId || ''))) throw new Error('A valid player id is required');
  const player = String(playerId).toLowerCase();

  // First leave any Raid still open, as the Leave button does: the host's role passes on and a
  // room left empty closes.
  const { rows: open } = await db.query(
    `select p.room_id from raid_participants p join raid_rooms r on r.id = p.room_id
      where p.player_id = $1 and p.left_at is null and r.status in ('lobby', 'playing')`, [player]);
  for (const { room_id } of open) await leaveRoom(db, { roomId: room_id, playerId: player });

  return db.transaction(async tx => {
    // Every Raid they were in or hosted gets its own stand-in id, so their Raids can't be linked
    // to each other either.
    const { rows: rooms } = await tx.query(
      `select room_id from raid_participants where player_id = $1 union select id from raid_rooms where host_id = $1`, [player]);
    const ids = rooms.map(r => r.room_id);
    const ghosts = ids.map(() => crypto.randomUUID());
    const map = [`{${ids.join(',')}}`, `{${ghosts.join(',')}}`];
    let raids = 0;
    if (ids.length) {
      // "<name> has lit a new fire": the name goes from the rooms they started a new Raid from.
      await tx.query(
        `update raid_rooms r set settings = jsonb_set(r.settings, '{next}', (r.settings->'next') - 'by')
           from raid_participants p
          where p.room_id = r.id and p.player_id = $1 and r.settings->'next'->>'by' = p.display_name`, [player]);
      const { rows } = await tx.query(
        `update raid_participants p set player_id = m.ghost, display_name = $4
           from unnest($2::uuid[], $3::uuid[]) as m(room_id, ghost)
          where p.room_id = m.room_id and p.player_id = $1 returning 1`, [player, ...map, ANON_NAME]);
      raids = rows.length;
      await tx.query(
        `update raid_rooms r set host_id = m.ghost from unnest($2::uuid[], $3::uuid[]) as m(room_id, ghost)
          where r.id = m.room_id and r.host_id = $1`, [player, ...map]);
      await tx.query(
        `update raid_rounds r set turn_order = array_replace(r.turn_order, $1::uuid, m.ghost),
                turn_player_id = case when r.turn_player_id = $1 then m.ghost else r.turn_player_id end
           from unnest($2::uuid[], $3::uuid[]) as m(room_id, ghost)
          where r.room_id = m.room_id and ($1::uuid = any(r.turn_order) or r.turn_player_id = $1)`, [player, ...map]);
      await tx.query(
        `update player_submissions s set player_id = m.ghost, raw_text = '', normalized = ''
           from raid_rounds r join unnest($2::uuid[], $3::uuid[]) as m(room_id, ghost) on m.room_id = r.room_id
          where s.raid_round_id = r.id and s.context = 'raid' and s.player_id = $1`, [player, ...map]);
    }
    // Daily and practice answers, and anything else still under their id.
    const { rows: answers } = await tx.query('delete from player_submissions where player_id = $1 returning 1', [player]);
    await tx.query('delete from rate_limits where key = any($1::text[])', [`{${SCOPES.map(s => `${s}:${player}`).join(',')}}`]);

    // The anonymous account itself (its profile goes with it). A dashboard account (editor or
    // admin) is kept: only its player data goes. Where the database user may not delete
    // accounts, the profile is deleted instead, leaving an empty anonymous account behind.
    const { rows: [profile] } = await tx.query('select role from profiles where id = $1', [player]);
    let account = 'deleted';
    if (profile && profile.role !== 'player') {
      account = 'kept';
    } else {
      const { rows: [can] } = await tx.query(`select has_table_privilege('auth.users', 'delete') as ok`);
      if (can.ok) await tx.query('delete from auth.users where id = $1', [player]);
      else await tx.query('delete from profiles where id = $1', [player]);
    }
    return { answers: answers.length, raids, account };
  });
}

// The nightly clean-up. Text goes in batches, so a long first run never holds many rows at once.
export async function cleanUpPlayerData(db, { textDays = TEXT_DAYS, raidNameHours = RAID_NAME_HOURS, batch = 5000 } = {}) {
  let texts = 0;
  for (;;) {
    const { rows } = await db.query(
      `with old as (
         select id from player_submissions
          where (raw_text <> '' or normalized <> '') and submitted_at < now() - make_interval(days => $1)
          limit $2 for update skip locked)
       update player_submissions s set raw_text = '', normalized = '' from old where s.id = old.id returning 1`,
      [textDays, batch]);
    texts += rows.length;
    if (rows.length < batch) break;
  }
  const ended = `r.status in ('finished', 'abandoned') and coalesce(r.finished_at, r.updated_at) < now() - make_interval(hours => $1)`;
  // The name is written into the SQL, not sent as a parameter, so the partial index of names
  // still to replace (see the privacy migration) is used.
  const { rows: names } = await db.query(
    `update raid_participants p set display_name = '${ANON_NAME}' from raid_rooms r
      where r.id = p.room_id and p.display_name <> '${ANON_NAME}' and ${ended} returning 1`, [raidNameHours]);
  await db.query(
    `update raid_rooms r set settings = jsonb_set(r.settings, '{next}', (r.settings->'next') - 'by')
      where r.settings->'next'->>'by' is not null and ${ended}`, [raidNameHours]);
  return { texts, names: names.length };
}
